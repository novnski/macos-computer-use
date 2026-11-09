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
        let engine = self.engine.clone();
        let loss_exit = self.loss_exit.clone();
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
                if let Some(id) = &id {
                    registry.terminal_done(
                        id,
                        result.is_ok() && engine.as_ref().is_some_and(|engine| engine.owner_lost()),
                        &loss_exit,
                    );
                }
                result
            };
            if result.is_err() {
                abort.cancel();
                lifetime.cancel();
            }
            result
        }
    }

    async fn receive(&mut self) -> Option<RxJsonRpcMessage<RoleServer>> {
        let message = tokio::select! {
            biased;
            _ = self.loss_exit.cancelled() => return None,
            message = self.inner.receive() => message?,
        };
        match &message {
            JsonRpcMessage::Request(request) => {
                match self.registry.begin(&request.id, &self.loss_exit) {
                    Ok(true) => {}
                    Ok(false) => return None,
                    Err(()) => {
                        // Duplicate active IDs can misroute a late reply.
                        self.abort.cancel();
                        self.lifetime.cancel();
                        return None;
                    }
                }
                // Requests arrive here in order, so this is the cell order handlers must keep.
                if is_cell(&request.request) {
                    self.registry.cell_arrived(&request.id);
                }
            }
            JsonRpcMessage::Notification(notification) => {
                if let ClientNotification::CancelledNotification(cancelled) =
                    &notification.notification
                    && let Some(id) = &cancelled.params.request_id
                {
                    match self.registry.cancel(id, &self.loss_exit) {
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
        Some(message)
    }

    async fn close(&mut self) -> Result<(), Self::Error> {
        let result = self.inner.close().await;
        self.registry.clear();
        result
    }
}
