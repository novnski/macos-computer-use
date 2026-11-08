// The MCP transport wrapper: progress ordering, terminal replies and engine-loss exit.
impl<T> Transport<RoleServer> for TrackedMcpTransport<T>
where
    T: Transport<RoleServer, Error = io::Error>,
{
    type Error = io::Error;

    fn send(
        &mut self,
        item: TxJsonRpcMessage<RoleServer>,
    ) -> impl std::future::Future<Output = Result<(), Self::Error>> + Send + 'static {
        let progress = match &item {
            JsonRpcMessage::Notification(value) => match &value.notification {
                ServerNotification::ProgressNotification(note) => {
                    Some(note.params.progress_token.clone())
                }
                _ => None,
            },
            _ => None,
        };
        let ticket = progress
            .as_ref()
            .and_then(|token| self.registry.ticket(token));
        if let Some(ticket) = &ticket {
            let captured = match serde_json::to_vec(&item) {
                Ok(encoded) => ticket.seen(encoded),
                Err(_) => false,
            };
            if !captured {
                ticket.dropped();
                ticket.seen_without_frame();
            }
        }
        let id = match &item {
            JsonRpcMessage::Response(value) => Some(value.id.clone()),
            JsonRpcMessage::Error(value) => value.id.clone(),
            _ => None,
        };
        if let Some(id) = &id {
            self.registry.terminal_started(id);
        }
        let send = self.inner.send(item);
        let registry = self.registry.clone();
        let abort = self.abort.clone();
        let lifetime = self.lifetime.clone();
        let gate = self.gate.clone();
        let priority = progress.is_none().then(|| Priority::new(gate.clone()));
        let engine_lost = self.engine_lost.clone();
        let in_flight = self.in_flight.clone();
        let engine_loss_exit = self.engine_loss_exit.clone();
        async move {
            let result = if progress.is_some() {
                if let Some(ticket) = ticket {
                    if ticket.is_suppressed() || gate.priority.load(Ordering::Acquire) > 0 {
                        let _ = ticket.suppress();
                        Ok(())
                    } else if let Ok(_serial) = gate.serial.clone().try_lock_owned() {
                        if ticket.is_suppressed() || gate.priority.load(Ordering::Acquire) > 0 {
                            let _ = ticket.suppress();
                            Ok(())
                        } else {
                            let result = WRITING_PROGRESS.scope(ticket.clone(), send).await;
                            if result.is_ok() && !ticket.complete() {
                                // Exact SDK-encoded progress line was never observed at output.
                                abort.cancel();
                                lifetime.cancel();
                                Err(io::Error::other("progress frame did not reach its writer"))
                            } else {
                                result
                            }
                        }
                    } else {
                        let _ = ticket.suppress();
                        Ok(())
                    }
                } else {
                    Ok(())
                }
            } else {
                let _serial = gate.serial.clone().lock_owned().await;
                let result = send.await;
                drop(priority);
                result
            };
            if result.is_err() {
                abort.cancel();
                lifetime.cancel();
            }
            if let Some(id) = &id {
                registry.terminal_done(id);
                let _ = in_flight.try_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                    count.checked_sub(1)
                });
                // After the engine is lost, every call is answered with engine_transport_failed.
                // Once such a reply is written and nothing else is in flight, end the session so
                // the client restarts its server and gets a verified new one.
                if result.is_ok()
                    && in_flight.load(Ordering::Acquire) == 0
                    && engine_lost.as_ref().is_some_and(|lost| lost())
                {
                    engine_loss_exit.cancel();
                }
            }
            result
        }
    }

    async fn receive(&mut self) -> Option<RxJsonRpcMessage<RoleServer>> {
        let message = self.inner.receive().await?;
        match &message {
            JsonRpcMessage::Request(request) if !self.registry.begin(&request.id) => {
                // Duplicate active IDs can misroute a late reply; close before admitting it.
                self.abort.cancel();
                self.lifetime.cancel();
                return None;
            }
            // Requests arrive here in order, so this is the cell order handlers must keep.
            JsonRpcMessage::Request(request) if is_cell(&request.request) => {
                self.registry.cell_arrived(&request.id);
            }
            JsonRpcMessage::Notification(notification) => {
                if let ClientNotification::CancelledNotification(cancelled) =
                    &notification.notification
                    && let Some(id) = &cancelled.params.request_id
                {
                    match self.registry.cancel(id) {
                        Ok(true) => self
                            .telemetry
                            .event(
                                mcu_telemetry::Level::Debug,
                                "mcp_progress_cancel_observed",
                                None,
                            )
                            .emit(),
                        Ok(false) => {}
                        Err(()) => {
                            self.abort.cancel();
                            self.lifetime.cancel();
                            return None;
                        }
                    }
                }
            }
            _ => {}
        }
        if matches!(message, JsonRpcMessage::Request(_)) {
            self.in_flight.fetch_add(1, Ordering::AcqRel);
        }
        Some(message)
    }

    async fn close(&mut self) -> Result<(), Self::Error> {
        let result = self.inner.close().await;
        self.registry.clear();
        result
    }
}
