struct WorkspaceWaitNotifications {
    center: objc2::rc::Retained<objc2_foundation::NSNotificationCenter>,
    observers: Vec<
        objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2_foundation::NSObjectProtocol>>,
    >,
}

impl Drop for WorkspaceWaitNotifications {
    fn drop(&mut self) {
        for observer in &self.observers {
            unsafe {
                self.center.removeObserver((&**observer).as_ref());
            }
        }
    }
}

fn wait_workspace_notifications(queue: Arc<WaitEventQueue>) -> WorkspaceWaitNotifications {
    use objc2_foundation::NSNotification;
    let center = NSWorkspace::sharedWorkspace().notificationCenter();
    let mut observers = Vec::new();
    for name in [
        "NSWorkspaceDidLaunchApplicationNotification",
        "NSWorkspaceDidTerminateApplicationNotification",
    ] {
        let queue = queue.clone();
        let label = name.to_string();
        let callback =
            block2::RcBlock::new(move |notification: std::ptr::NonNull<NSNotification>| {
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    if queue.stop.load(Ordering::Acquire) {
                        return;
                    }
                    let notification = unsafe { notification.as_ref() };
                    let target = notification
                        .userInfo()
                        .and_then(|info| {
                            info.objectForKey(unsafe { objc2_app_kit::NSWorkspaceApplicationKey })
                        })
                        .and_then(|object| object.downcast::<NSRunningApplication>().ok());
                    if let Some(target) = target {
                        // Terminated applications no longer appear in Workspace inventory. Keep the
                        // event's exact PID/bundle identity; do not resolve or activate a replacement.
                        let pid = target.processIdentifier();
                        let name = target
                            .localizedName()
                            .map(|name| name.to_string())
                            .unwrap_or_default();
                        let bundle_id = target.bundleIdentifier().map(|id| id.to_string());
                        let event_app = RunningApplication {
                            pid,
                            name,
                            bundle_id,
                            active: false,
                            activation_policy: ActivationPolicy::Regular,
                        };
                        wait_queue_event(
                            &queue,
                            NativeWaitEvent {
                                notification: label.clone(),
                                element_id: None,
                                element: None,
                                app: Some(event_app),
                            },
                        );
                    }
                }));
            });
        let observer = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(&NSString::from_str(name)),
                None,
                None,
                &callback,
            )
        };
        observers.push(observer);
    }
    WorkspaceWaitNotifications { center, observers }
}
