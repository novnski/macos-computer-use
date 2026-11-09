/// A recovery probe is read-only and must reach the recorded kernel peer. Any reply or any
/// uncertainty keeps the owner alive; only five full seconds of verified silence is evidence.
pub(crate) fn probe_owner_health(
    owner: &crate::action_lock_identity::OwnerReceipt,
    control: &RequestControl,
) -> crate::action_lock_identity::HealthProbe {
    use crate::action_lock_identity::HealthProbe;
    use std::{
        os::fd::{FromRawFd, OwnedFd},
        time::Instant,
    };
    if !owner.verified()
        || control
            .remaining()
            .is_some_and(|remaining| remaining < Duration::from_secs(6))
    {
        return HealthProbe::Uncertain;
    }
    let raw = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
    if raw < 0 {
        return HealthProbe::Uncertain;
    }
    let owned = unsafe { OwnedFd::from_raw_fd(raw) };
    if unsafe { libc::fcntl(raw, libc::F_SETFL, libc::O_NONBLOCK) } < 0
        || unsafe { libc::fcntl(raw, libc::F_SETFD, libc::FD_CLOEXEC) } < 0
    {
        return HealthProbe::Uncertain;
    }
    let bytes = owner.endpoint.path.as_bytes();
    let mut address: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    if bytes.len() >= address.sun_path.len() {
        return HealthProbe::Uncertain;
    }
    address.sun_family = libc::AF_UNIX as libc::sa_family_t;
    #[cfg(target_os = "macos")]
    {
        address.sun_len = std::mem::size_of::<libc::sockaddr_un>() as u8;
    }
    for (target, source) in address.sun_path.iter_mut().zip(bytes) {
        *target = *source as std::ffi::c_char;
    }
    let result = unsafe {
        libc::connect(
            raw,
            (&raw const address).cast(),
            std::mem::size_of_val(&address) as libc::socklen_t,
        )
    };
    if result != 0
        && !std::io::Error::last_os_error()
            .raw_os_error()
            .is_some_and(|error| {
                error == libc::EINPROGRESS || error == libc::EWOULDBLOCK || error == libc::EAGAIN
            })
    {
        return HealthProbe::Uncertain;
    }
    let connect_deadline = Instant::now() + Duration::from_secs(1);
    loop {
        if control.check_before_dispatch().is_err() || Instant::now() >= connect_deadline {
            return HealthProbe::Uncertain;
        }
        let mut poll = libc::pollfd {
            fd: raw,
            events: libc::POLLOUT,
            revents: 0,
        };
        if unsafe { libc::poll(&raw mut poll, 1, 25) } > 0 {
            let mut error = 0_i32;
            let mut size = std::mem::size_of::<i32>() as libc::socklen_t;
            if unsafe {
                libc::getsockopt(
                    raw,
                    libc::SOL_SOCKET,
                    libc::SO_ERROR,
                    (&raw mut error).cast(),
                    &raw mut size,
                )
            } != 0
                || error != 0
            {
                return HealthProbe::Uncertain;
            }
            break;
        }
    }
    let mut peer = 0_i32;
    let mut length = std::mem::size_of::<i32>() as libc::socklen_t;
    #[cfg(target_os = "macos")]
    if unsafe {
        libc::getsockopt(
            raw,
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&raw mut peer).cast(),
            &raw mut length,
        )
    } != 0
        || length as usize != std::mem::size_of::<i32>()
        || peer != owner.pid
    {
        return HealthProbe::Uncertain;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (peer, length);
        return HealthProbe::Uncertain;
    }
    let mut peer_uid = 0;
    let mut peer_gid = 0;
    if unsafe { libc::getpeereid(raw, &raw mut peer_uid, &raw mut peer_gid) } != 0
        || peer_uid != owner.uid()
    {
        return HealthProbe::Uncertain;
    }
    let mut stream = UnixStream::from(owned);
    if stream.set_nonblocking(false).is_err()
        || stream
            .set_write_timeout(Some(Duration::from_millis(250)))
            .is_err()
        || control
            .remaining()
            .is_some_and(|remaining| remaining < Duration::from_secs(5))
    {
        return HealthProbe::Uncertain;
    }
    let id = Uuid::new_v4();
    let message = EngineMessage::Call {
        id,
        trace: Box::new(TraceContext::root()),
        timeout_ms: 5_000,
        deadline_monotonic_ns: None,
        session_id: EngineTarget::Unbound("worker-health-recovery".into()),
        input_wait_ms: 0,
        activity_client: Some("Worker health recovery".into()),
        activity_summary: None,
        progress: false,
        capture_artifact_v1: false,
        request: Box::new(EngineRequest::Health),
    };
    if write_json_line(&mut stream, &message).is_err() || stream.set_nonblocking(true).is_err() {
        return HealthProbe::Uncertain;
    }
    let until = Instant::now() + Duration::from_secs(5);
    let mut frame = Vec::new();
    let mut chunk = [0_u8; 4096];
    loop {
        if control.check_before_dispatch().is_err() {
            return HealthProbe::Uncertain;
        }
        if Instant::now() >= until {
            return if frame.is_empty() && owner.verified() {
                HealthProbe::Silent
            } else {
                HealthProbe::Uncertain
            };
        }
        match stream.read(&mut chunk) {
            Ok(0) => return HealthProbe::Uncertain,
            Ok(count) => {
                frame.extend_from_slice(&chunk[..count]);
                if frame.len() > 65_536 {
                    return HealthProbe::Uncertain;
                }
                if let Some(end) = frame.iter().position(|byte| *byte == b'\n') {
                    let Ok(reply) = serde_json::from_slice::<EngineReply>(&frame[..end]) else {
                        return HealthProbe::Uncertain;
                    };
                    if reply.id != id {
                        return HealthProbe::Uncertain;
                    }
                    if let Some(EngineResponse::Health(health)) = &reply.data
                        && (health.pid != owner.pid as u32
                            || health.process_start != owner.start()
                            || health.instance_id != owner.instance)
                    {
                        return HealthProbe::Uncertain;
                    }
                    return HealthProbe::Responsive;
                }
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                ) =>
            {
                let mut poll = libc::pollfd {
                    fd: stream.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                unsafe {
                    libc::poll(&raw mut poll, 1, 25);
                }
            }
            Err(_) => return HealthProbe::Uncertain,
        }
    }
}
