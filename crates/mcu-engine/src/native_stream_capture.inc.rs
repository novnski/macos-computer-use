// Continuous ScreenCaptureKit window source. Only the newest native frame is retained.
// Privacy is applied by next_frame after fresh before/after AX scans; unmasked bytes never
// leave this private source and are erased when the stream stops.
use objc2::{Encode,Encoding,msg_send,rc::Retained,runtime::{AnyClass,AnyObject,AnyProtocol,Bool,ClassBuilder,Sel}};
use std::sync::{Arc,Weak};
#[derive(Clone,Copy)]
#[repr(C)]
struct StreamTime {value:i64,timescale:i32,flags:u32,epoch:i64}
unsafe impl Encode for StreamTime {const ENCODING:Encoding=Encoding::Struct("?",&[i64::ENCODING,i32::ENCODING,u32::ENCODING,i64::ENCODING]);}
#[link(name="CoreMedia",kind="framework")]
unsafe extern "C" {
    fn CMSampleBufferGetImageBuffer(sample:*const c_void)->*const c_void;
    fn CMSampleBufferGetSampleAttachmentsArray(sample:*const c_void,create:bool)->*const c_void;
}
#[link(name="VideoToolbox",kind="framework")]
unsafe extern "C" {fn VTCreateCGImageFromCVPixelBuffer(buffer:*const c_void,options:*const c_void,image:*mut *mut core_graphics::sys::CGImage)->i32;}
#[link(name="ScreenCaptureKit",kind="framework")]
unsafe extern "C" {#[link_name="SCStreamFrameInfoStatus"] static STREAM_FRAME_STATUS:*const c_void;}
unsafe extern "C" {fn dispatch_queue_create(label:*const std::ffi::c_char,attributes:*const c_void)->*mut c_void;fn dispatch_release(object:*mut c_void);fn dispatch_retain(object:*mut c_void);}

#[derive(Default)]
struct StreamFrames {sequence:u64,latest:Option<RawCapture>,failure:Option<&'static str>}
struct StreamState {frames:Mutex<StreamFrames>,width:u32,height:u32,scale:f64}
static STREAM_OUTPUTS:OnceLock<Mutex<HashMap<usize,Weak<StreamState>>>>=OnceLock::new();
static STREAM_CLASS_LOCK:Mutex<()>=Mutex::new(());
static STREAM_OUTPUT_CLASS:OnceLock<&'static AnyClass>=OnceLock::new();
fn stream_outputs()->&'static Mutex<HashMap<usize,Weak<StreamState>>>{STREAM_OUTPUTS.get_or_init(||Mutex::new(HashMap::new()))}
fn stream_state(object:&AnyObject)->Option<Arc<StreamState>>{stream_outputs().lock().unwrap_or_else(std::sync::PoisonError::into_inner).get(&((object as *const AnyObject) as usize)).and_then(Weak::upgrade)}
unsafe extern "C-unwind" fn stream_sample(object:&AnyObject,_selector:Sel,_stream:*mut AnyObject,sample:*const c_void,kind:isize){
    if kind!=0||sample.is_null(){return;}
    let Some(state)=stream_state(object)else{return;};
    let result=objc2::rc::autoreleasepool(|_|{
        // SAFETY: sample and its attachments/image buffer are owned by SCK for this callback.
        let attachments=unsafe{CMSampleBufferGetSampleAttachmentsArray(sample,false)};
        if attachments.is_null(){return Err("recording_frame_status_unavailable");}
        let attachments:CFArray<CFDictionary<CFString,CFType>>=unsafe{CFArray::wrap_under_get_rule(attachments.cast())};
        let Some(row)=attachments.get(0)else{return Err("recording_frame_status_unavailable");};
        let key=unsafe{CFString::wrap_under_get_rule(STREAM_FRAME_STATUS.cast())};
        let status=dictionary_number(&row,&key).ok_or("recording_frame_status_unavailable")?;
        if status==1{return Ok(None);}
        if status!=0{return Err("recording_stream_incomplete");}
        let buffer=unsafe{CMSampleBufferGetImageBuffer(sample)};
        if buffer.is_null(){return Err("recording_stream_incomplete");}
        let mut image=std::ptr::null_mut();
        if unsafe{VTCreateCGImageFromCVPixelBuffer(buffer,std::ptr::null(),&mut image)}!=0||image.is_null(){return Err("recording_frame_invalid");}
        let image=unsafe{core_graphics::image::CGImage::from_ptr(image)};
        cg_image_rgba(&image,state.scale,state.width as usize,state.height as usize).map(Some).map_err(|_|"recording_geometry_changed")
    });
    let mut frames=state.frames.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    match result {
        Ok(Some(raw))=>{frames.latest=Some(raw);frames.sequence=frames.sequence.wrapping_add(1);},
        Ok(None)=>{if frames.latest.is_some(){frames.sequence=frames.sequence.wrapping_add(1);}},
        Err("recording_stream_incomplete")=>{frames.latest=None;},
        Err(code)=>{frames.latest=None;frames.failure=Some(code);},
    }
}
unsafe extern "C-unwind" fn stream_stopped(object:&AnyObject,_selector:Sel,_stream:*mut AnyObject,_error:*mut AnyObject){
    if let Some(state)=stream_state(object){let mut frames=state.frames.lock().unwrap_or_else(std::sync::PoisonError::into_inner);frames.latest=None;frames.failure=Some("recording_stream_stopped");}
}
fn stream_output_class()->Result<&'static AnyClass,EngineError>{
    if let Some(class)=STREAM_OUTPUT_CLASS.get(){return Ok(class);}
    let _registration=STREAM_CLASS_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(class)=STREAM_OUTPUT_CLASS.get(){return Ok(class);}
    let superclass=AnyClass::get(c"NSObject").ok_or_else(||super::perception::error("recording_stream_unavailable","NSObject is unavailable"))?;
    let mut builder=ClassBuilder::new(c"MCURustPrivacyStreamOutput",superclass).ok_or_else(||super::perception::error("recording_stream_unavailable","Native stream delegate class could not register"))?;
    if let Some(protocol)=AnyProtocol::get(c"SCStreamOutput"){builder.add_protocol(protocol);}
    if let Some(protocol)=AnyProtocol::get(c"SCStreamDelegate"){builder.add_protocol(protocol);}
    unsafe {
        builder.add_method(objc2::sel!(stream:didOutputSampleBuffer:ofType:),stream_sample as unsafe extern "C-unwind" fn(&AnyObject,Sel,*mut AnyObject,*const c_void,isize));
        builder.add_method(objc2::sel!(stream:didStopWithError:),stream_stopped as unsafe extern "C-unwind" fn(&AnyObject,Sel,*mut AnyObject,*mut AnyObject));
    }
    let class=builder.register();let _=STREAM_OUTPUT_CLASS.set(class);Ok(class)
}
struct StreamPointer(usize);
impl StreamPointer {fn take(mut self)->usize{let pointer=self.0;self.0=0;pointer}}
impl Drop for StreamPointer {fn drop(&mut self){if self.0!=0{drop(unsafe{Retained::<AnyObject>::from_raw(self.0 as *mut AnyObject)});}}}
struct StreamQueueKeep(usize);
impl Drop for StreamQueueKeep {fn drop(&mut self){unsafe{dispatch_release(self.0 as *mut c_void);}}}
pub(super) struct ScreenStream {job:Arc<CaptureJob>,stream:Retained<AnyObject>,output:Retained<AnyObject>,queue:*mut c_void,state:Arc<StreamState>,template:ScreenCapture}
impl ScreenStream {
    pub(super) fn new(first:&ScreenCapture,fps:u8,control:&RequestControl)->Result<Self,EngineError>{
        use block2::RcBlock;
        use objc2::AnyThread;
        use objc2_screen_capture_kit::{SCContentFilter,SCShareableContent,SCStream,SCStreamConfiguration};
        capture_checkpoint(control)?;
        let job=CaptureJob::begin();
        let output:Retained<AnyObject>=unsafe{msg_send![stream_output_class()?,new]};
        let state=Arc::new(StreamState{frames:Mutex::new(StreamFrames::default()),width:first.pixel_width,height:first.pixel_height,scale:first.pixels_per_point});
        let output_pointer=(&*output as *const AnyObject) as usize;
        stream_outputs().lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(output_pointer,Arc::downgrade(&state));
        let queue=unsafe{dispatch_queue_create(c"dev.novnski.mcu.privacy-stream".as_ptr(),std::ptr::null())};
        if queue.is_null(){stream_outputs().lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&output_pointer);return Err(super::perception::error("recording_stream_unavailable","Stream callback queue unavailable"));}
        let queue_pointer=queue as usize;let pid=first.app.pid;let id=first.window_id;
        let width=first.pixel_width as usize;let height=first.pixel_height as usize;let expected=first.frame;
        let callback_control=control.clone();let (sender,receiver)=std::sync::mpsc::sync_channel(1);
        let retained_job=job.clone();
        let retained_output=output.clone();unsafe{dispatch_retain(queue);}
        let retained_queue=StreamQueueKeep(queue_pointer);
        let callback=RcBlock::new(move|content:*mut SCShareableContent,native_error:*mut objc2_foundation::NSError|{
            let _retained_native=(&retained_output,&retained_queue,&retained_job);
            let result=(||{
                capture_checkpoint(&callback_control)?;
                if !native_error.is_null(){return Err(sck_error(unsafe{&*native_error}));}
                if content.is_null(){return Err(EngineError::WindowNotFound);}
                let content=unsafe{&*content};
                let window=unsafe{content.windows()}.iter().find(|window|unsafe{window.windowID()}==id&&unsafe{window.owningApplication()}.is_some_and(|owner|unsafe{owner.processID()}==pid)).ok_or(EngineError::WindowNotFound)?;
                let live=capture_window_bounds(pid,id)?;
                if !capture_dimensions_match(expected,live){return Err(super::perception::error("recording_geometry_changed","Native stream target changed dimensions"));}
                let filter=unsafe{SCContentFilter::initWithDesktopIndependentWindow(SCContentFilter::alloc(),&window)};
                let config=unsafe{SCStreamConfiguration::new()};
                unsafe {
                    config.setWidth(width);config.setHeight(height);config.setShowsCursor(false);config.setCapturesAudio(false);config.setIgnoreShadowsSingleWindow(true);config.setIgnoreGlobalClipSingleWindow(true);config.setShouldBeOpaque(false);
                    let _:()=msg_send![&*config,setPixelFormat:u32::from_be_bytes(*b"BGRA")];
                    let _:()=msg_send![&*config,setQueueDepth:3isize];
                    let _:()=msg_send![&*config,setMinimumFrameInterval:StreamTime{value:1,timescale:i32::from(fps),flags:1,epoch:0}];
                }
                let stream:Retained<SCStream>=unsafe{msg_send![SCStream::alloc(),initWithFilter:&*filter,configuration:&*config,delegate:&*(output_pointer as *const AnyObject)]};
                let mut add_error:*mut AnyObject=std::ptr::null_mut();
                let added:Bool=unsafe{msg_send![&*stream,addStreamOutput:&*(output_pointer as *const AnyObject),type:0isize,sampleHandlerQueue:queue_pointer as *mut c_void,error:&mut add_error]};
                if !added.as_bool(){return Err(super::perception::error("recording_stream_unavailable","ScreenCaptureKit refused the bounded screen output"));}
                Ok(StreamPointer(Retained::into_raw(stream) as usize))
            })();
            // The RAII channel payload releases a late stream whether the receiver closed
            // before send or abandoned an already queued result after cancellation.
            let _=sender.send(result);
        });
        unsafe{SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(true,false,&callback);}
        let pointer=match stream_wait(&receiver,control){Ok(pointer)=>pointer.take(),Err(error)=>{unsafe{dispatch_release(queue);}stream_outputs().lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&output_pointer);return Err(error);}};
        let stream=unsafe{Retained::<AnyObject>::from_raw(pointer as *mut AnyObject)}.ok_or_else(||super::perception::error("recording_stream_unavailable","Native stream was not retained"))?;
        let result=Self{job,stream,output,queue,state,template:first.clone()};
        let (sender,receiver)=std::sync::mpsc::sync_channel(1);
        let completion=RcBlock::new(move|native_error:*mut objc2_foundation::NSError|{let outcome=if native_error.is_null(){Ok(())}else{Err(sck_error(unsafe{&*native_error}))};let _=sender.send(outcome);});
        capture_require_confirmation_before_dispatch()?;capture_checkpoint(control)?;
        unsafe{let _:()=msg_send![&*result.stream,startCaptureWithCompletionHandler:&*completion];}
        let started=stream_wait(&receiver,control);capture_record_consent_outcome(&started);started?;
        Ok(result)
    }
    pub(super) fn next_frame(&self,control:&RequestControl)->Result<ScreenCapture,EngineError>{
        perception_validate_retained(&self.template,control)?;
        let root=AXUIElement::application(self.template.app.pid);root.set_messaging_timeout(0.2).map_err(|error|EngineError::AccessibilityRead(error.to_string()))?;
        let window=capture_window(&root,self.template.app.pid,Some(self.template.window_id),control)?;
        let frame=capture_window_frame(&window,control)?;
        if frame!=self.template.frame{return Err(super::perception::error("recording_geometry_changed","Continuous capture window moved or resized"));}
        let before=capture_secure_regions(&window,control)?;
        let sequence=self.state.frames.lock().unwrap_or_else(std::sync::PoisonError::into_inner).sequence;
        let deadline=Instant::now()+Duration::from_secs(2);
        let mut raw=loop{
            capture_checkpoint(control)?;
            {let frames=self.state.frames.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                if let Some(code)=frames.failure{return Err(super::perception::error(code,"Continuous native stream stopped or returned invalid frame metadata"));}
                if frames.sequence!=sequence{if let Some(raw)=&frames.latest{break raw.clone();}}}
            if Instant::now()>=deadline{return Err(super::perception::error("recording_frame_timeout","Continuous stream delivered no fresh complete or idle frame"));}
            std::thread::sleep(Duration::from_millis(2));
        };
        let after=capture_secure_regions(&window,control)?;
        if before!=after||capture_window_frame(&window,control)?!=frame{return Err(EngineError::CapturePrivacyIncomplete("Secure geometry changed during continuous frame selection".into()));}
        redact_capture_rgba(&mut raw.rgba,raw.width,raw.height,frame,&after)?;
        let mut capture=self.template.clone();capture.png=encode_rgba(raw.width,raw.height,&raw.rgba)?;capture.redactions=after.len();capture.redacted_regions=after;capture.capture_engine="screen_capture_kit_stream".into();capture.source_time=Some(raw.source_time);
        perception_validate_capture(&capture,control)?;Ok(capture)
    }
}
fn stream_wait<T>(receiver:&std::sync::mpsc::Receiver<Result<T,EngineError>>,control:&RequestControl)->Result<T,EngineError>{
    let deadline=Instant::now()+Duration::from_secs(8);
    loop{capture_checkpoint(control)?;if Instant::now()>=deadline{return Err(EngineError::CaptureTimeout);}
        match receiver.recv_timeout(Duration::from_millis(10)){Ok(result)=>return result,Err(std::sync::mpsc::RecvTimeoutError::Timeout)=>{},Err(_)=>return Err(super::perception::error("recording_stream_unavailable","Native stream completion disappeared")),}}
}
impl Drop for ScreenStream {
    fn drop(&mut self){
        let job=self.job.clone();
        let completion=block2::RcBlock::new(move|_: *mut objc2_foundation::NSError|{let _job=&job;});
        unsafe{let _:()=msg_send![&*self.stream,stopCaptureWithCompletionHandler:&*completion];}
        stream_outputs().lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&((&*self.output as *const AnyObject) as usize));
        {let mut frames=self.state.frames.lock().unwrap_or_else(std::sync::PoisonError::into_inner);frames.latest=None;}
        unsafe{dispatch_release(self.queue);}
    }
}
