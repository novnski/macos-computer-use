// Invoked only by the private-VM command-line gate, never by an MCP tool or JS method.
impl MigrationServer {
    pub(crate) async fn capture_artifact_adapter_check(&self) -> Result<(), String> {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        if std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() != Ok("1")
            || self.remote_engine.is_none()
        {
            return Err(
                "capture artifact adapter check requires the existing private VM engine".into(),
            );
        }
        let mut stdin = BufReader::new(mcu_browser::native::stdin_transport().map_err(|error| error.to_string())?);
        let mut input = Vec::new();
        {
            let mut request = (&mut stdin).take(16 * 1024 + 1);
            tokio::time::timeout(std::time::Duration::from_secs(10), request.read_until(b'\n', &mut input))
                .await.map_err(|_| "adapter input timed out".to_owned())?
                .map_err(|error| error.to_string())?;
        }
        if input.len() > 16 * 1024 || input.last() != Some(&b'\n') {
            return Err("adapter input must be one line within 16 KiB".into());
        }
        let input: Value = serde_json::from_slice(&input).map_err(|error| error.to_string())?;
        let app = input["app"]
            .as_str()
            .filter(|app| !app.is_empty())
            .ok_or("adapter app required")?;
        let format = input["format"]
            .as_str()
            .filter(|value| ["png", "jpeg"].contains(value))
            .ok_or("adapter format required")?;
        let cancellation = CancellationToken::new();
        // The engine owns the immutable diagnostic gate and must accept this before any capture.
        self.public_request(
            "diagnostic",
            json!({"operation":"capture_artifacts","command":{"action":"status"}}),
            cancellation.clone(),
        )
        .await
        .map_err(|error| error.message)?;
        let observe =
            mcu_engine::ObserveOptions::bounded(super::app_target(app.to_owned()), 500, 14);
        let response = self.public_request("perceive", json!({"observe":observe,"includeScreenshot":true,"captureAuthority":true,"image":{"format":format}}), cancellation.clone()).await.map_err(|error| error.message)?;
        let EngineResponse::Perception(perception) = response else {
            return Err("adapter capture response mismatch".into());
        };
        let observation = serde_json::to_value(&perception.observation).map_err(|error| error.to_string())?;
        let screenshot = perception.screenshot.ok_or("adapter screenshot absent")?;
        let artifact = screenshot
            .artifact
            .clone()
            .ok_or("adapter capture did not negotiate an artifact")?;
        let image = self
            .resolved_native_image(screenshot, cancellation.clone())
            .await
            .map_err(|error| error.message)?;
        let inline_shape = super::production_shape::ResultShape::for_image_output("inline")?;
        let file_shape = super::production_shape::ResultShape::for_image_output("file")?;
        let inline_block = inline_shape
            .binary_image("adapter-check", &image, 0)
            .map_err(|error| error.message)?;
        let file_block = file_shape
            .binary_image("adapter-check", &image, 0)
            .map_err(|error| error.message)?;
        let replay = file_block.clone();
        let (inline, inline_delivery) = inline_shape.apply(
            "adapter-check",
            "js",
            CallToolResult::success(vec![inline_block]),
        );
        let (file, file_delivery) = file_shape.apply(
            "adapter-check",
            "js",
            CallToolResult::success(vec![file_block]),
        );
        if !inline_shape.image_available(&inline, &inline_delivery, 0)
            || !file_shape.image_available(&file, &file_delivery, 0)
        {
            return Err("adapter did not preserve image witnesses".into());
        }
        let (replayed, replayed_delivery) =
            file_shape.apply("adapter-check", "js", CallToolResult::success(vec![replay]));
        if file_shape.image_available(&replayed, &replayed_delivery, 0)
            || replayed.is_error != Some(true)
        {
            return Err("consumed receipt manufactured another image witness".into());
        }
        let public_file_block = file.content[0].clone();
        if file_shape.image_source(&public_file_block, 0) {
            return Err("a bare public file path manufactured an image source".into());
        }
        let shifted = file_shape
            .binary_image("adapter-check", &image, 0)
            .map_err(|error| error.message)?;
        let (shifted, shifted_delivery) = file_shape.apply(
            "adapter-check",
            "js",
            CallToolResult::success(vec![ContentBlock::text("prefix"), shifted]),
        );
        if file_shape.image_available(&shifted, &shifted_delivery, 0)
            || shifted.is_error != Some(true)
        {
            return Err("a shifted source manufactured an image witness".into());
        }
        let tampered = file_shape
            .binary_image("adapter-check", &image, 0)
            .map_err(|error| error.message)?;
        let (tampered, tampered_delivery) = file_shape.apply(
            "adapter-check",
            "js",
            CallToolResult::success(vec![tampered]),
        );
        let tampered_block =
            serde_json::to_value(&tampered.content[0]).map_err(|error| error.to_string())?;
        let tampered_body: Value = serde_json::from_str(
            tampered_block["text"]
                .as_str()
                .ok_or("tampered file text absent")?,
        )
        .map_err(|error| error.to_string())?;
        let tampered_path = tampered_body["imageFile"]["path"]
            .as_str()
            .ok_or("tampered file path absent")?;
        let mut tampered_bytes = std::fs::read(tampered_path).map_err(|error| error.to_string())?;
        tampered_bytes[0] ^= 1;
        std::fs::write(tampered_path, tampered_bytes).map_err(|error| error.to_string())?;
        if file_shape.image_available(&tampered, &tampered_delivery, 0) {
            return Err("modified file retained its image witness".into());
        }
        let helper = std::env::var_os("MACOS_COMPUTER_USE_ADAPTER_MUTATION_HELPER").ok_or("external mutation helper missing")?;
        let growing = file_shape.binary_image("adapter-check", &image, 0).map_err(|error| error.message)?;
        let (growing, growing_delivery) = file_shape.apply("adapter-check", "js", CallToolResult::success(vec![growing]));
        let growing_block = serde_json::to_value(&growing.content[0]).map_err(|error| error.to_string())?;
        let growing_body: Value = serde_json::from_str(growing_block["text"].as_str().ok_or("growth image text absent")?).map_err(|error| error.to_string())?;
        let growing_path = growing_body["imageFile"]["path"].as_str().ok_or("growth image path absent")?;
        let expected_length = growing_body["imageFile"]["bytes"].as_u64().ok_or("growth image size absent")?;
        let ready = std::path::PathBuf::from(format!("{growing_path}.ready"));
        let stop = std::path::PathBuf::from(format!("{growing_path}.stop"));
        let mut writer = None;
        let started = std::time::Instant::now();
        let (growth_valid, read_bytes) = file_shape.image_file_growth_probe(&growing_delivery, 0, || {
            writer = std::process::Command::new(&helper).arg(growing_path).arg(&ready).arg(&stop).stdout(std::process::Stdio::null()).spawn().ok();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
            while !ready.exists() && std::time::Instant::now() < deadline { std::thread::sleep(std::time::Duration::from_millis(1)); }
        });
        std::fs::write(&stop, b"stop").map_err(|error| error.to_string())?;
        let writer_status = writer.ok_or("external mutation helper did not start")?.wait().map_err(|error| error.to_string())?;
        if growth_valid || read_bytes != expected_length + 1 || !ready.exists() || !writer_status.success() || started.elapsed() > std::time::Duration::from_secs(5) {
            return Err(format!("external growth was not rejected within its exact read bound: valid={growth_valid} bytes={read_bytes} limit={}", expected_length + 1));
        }
        let file_growth = json!({"readBytes":read_bytes,"limit":expected_length+1,"elapsedMs":started.elapsed().as_millis(),"writerExit":writer_status.code(),"rejected":!growth_valid});
        let handle = uuid::Uuid::new_v4().to_string();
        let bridge = std::sync::Arc::new(AdapterImageBridge {
            native: self.native_bridge.clone(), handle: handle.clone(), observation,
            used: std::sync::atomic::AtomicBool::new(false),
        });
        let javascript = mcu_js::JsSession::new(bridge.clone(), self.lifetime.child_token());
        let probe = javascript.submit_traced("0".into(), std::time::Duration::from_secs(10),
            cancellation.clone(), super::request_trace()).await;
        if let Some(error) = probe.error { return Err(error.message); }
        {
            let mut cache = self.native_bridge.images.lock().expect("adapter JS cache");
            cache.generation = probe.generation;
            cache.entries.push(super::js_native_extra::StoredImage {
                app: app.into(), handle, generation: probe.generation, image: image.clone(),
                authority_pair: None,
            });
        }
        let code = format!("const target=await cua.getApp({});await nodeRepl.emitImage(await target.getScreenshot({{emit:false}}))",
            serde_json::to_string(app).map_err(|error| error.to_string())?);
        let js = javascript.submit_traced(code, std::time::Duration::from_secs(10), cancellation, super::request_trace()).await;
        if !bridge.used.load(std::sync::atomic::Ordering::Acquire) { return Err("JS did not read the captured native image".into()); }
        if let Some(error) = js.error {
            return Err(error.message);
        }
        let js_image = js
            .output
            .into_iter()
            .find_map(|output| match output {
                mcu_js::JsOutput::Image(image) => Some(image),
                _ => None,
            })
            .ok_or("JS bridge returned no image")?;
        let inline = serde_json::to_value(&inline.content[0]).map_err(|error| error.to_string())?;
        let file_block =
            serde_json::to_value(public_file_block).map_err(|error| error.to_string())?;
        let file: Value = serde_json::from_str(
            file_block["text"]
                .as_str()
                .ok_or("file adapter text absent")?,
        )
        .map_err(|error| error.to_string())?;
        let lifecycle = self.check_output_lifecycle(&image, std::path::Path::new(file["imageFile"]["path"].as_str().ok_or("public file missing")?), app).await?;
        let inline_counts = inline_shape.conversion_counts();
        let file_counts = file_shape.conversion_counts();
        if inline_counts.0 != 1 || file_counts != (0, 0) {
            return Err("unexpected adapter conversion count".into());
        }
        let report = json!({"artifact":artifact,"inline":inline,"file":file["imageFile"],
            "js":{"bytes":js_image.bytes.as_ref(),"mimeType":js_image.mime_type},"captures":1,
            "conversions":{"internalBase64Encode":file_counts.0,"internalBase64Decode":inline_counts.1+file_counts.1},
            "outputLifecycle":lifecycle,"fileGrowth":file_growth,"witnesses":{"receiptReplayRefused":true,"bareFileRefused":true,"shiftedSourceRefused":true,"modifiedFileRefused":true}});
        let mut stdout = mcu_browser::native::stdout_transport().map_err(|error| error.to_string())?;
        let line = format!("{report}\n");
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            stdout.write_all(line.as_bytes()).await?;
            stdout.flush().await
        }).await.map_err(|_| "adapter report write timed out".to_owned())?
          .map_err(|error| error.to_string())?;
        // Keep the actual file shape alive until the external process verifies its file.
        let mut acknowledgment = Vec::new();
        let mut reply = (&mut stdin).take(16);
        tokio::time::timeout(std::time::Duration::from_secs(10), reply.read_until(b'\n', &mut acknowledgment))
            .await.map_err(|_| "adapter file inspection timed out".to_owned())?
            .map_err(|error| error.to_string())?;
        if acknowledgment.as_slice() != b"read\n" {
            return Err("adapter file inspection was not acknowledged".into());
        }
        Ok(())
    }
}

include!("capture_output_lifecycle_checks.inc.rs");


// Only the private adapter check constructs this bridge. Production cells keep their
// ordinary bootstrap and cannot address the removed low-level globals.
struct AdapterImageBridge {
    native: std::sync::Arc<super::js_native::NativeJsBridge>,
    handle: String,
    observation: Value,
    used: std::sync::atomic::AtomicBool,
}
impl mcu_js::JsBridge for AdapterImageBridge {
    fn call(
        &self,
        method: &str,
        args: Value,
        control: &mcu_js::JsCallContext,
    ) -> Result<Value, mcu_js::JsError> {
        control.check()?;
        if method == "native.configuration"
            || (method == "cua.help" && args == json!(["bootstrap"]))
        {
            return mcu_js::JsBridge::call(self.native.as_ref(), method, args, control);
        }
        if method != "native.observe" {
            return Err(mcu_js::JsError::new(
                "unsupported_api",
                "adapter check permits only configuration, bootstrap help and its captured observation",
            ));
        }
        control.mark_app_content();
        Ok(self.observation.clone())
    }

    fn capture(
        &self,
        args: Value,
        control: &mcu_js::JsCallContext,
    ) -> Result<mcu_js::JsImage, mcu_js::JsError> {
        control.check()?;
        if args.get("nativePerceive").is_none()
            || self.used.swap(true, std::sync::atomic::Ordering::AcqRel)
        {
            return Err(mcu_js::JsError::new(
                "unsupported_api",
                "adapter check allows one read of the captured image",
            ));
        }
        let mut image = mcu_js::JsBridge::capture(
            self.native.as_ref(),
            json!({"nativeImageHandle":&self.handle}),
            control,
        )?;
        image.metadata["observation"] = self.observation.clone();
        image.metadata["imageHandle"] = json!(&self.handle);
        Ok(image)
    }

    fn image_delivered(
        &self,
        handle: &str,
        control: &mcu_js::JsCallContext,
    ) -> Result<(), mcu_js::JsError> {
        mcu_js::JsBridge::image_delivered(self.native.as_ref(), handle, control)
    }
}
