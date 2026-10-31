use objc2::{msg_send,rc::{Allocated,Retained},runtime::{AnyClass,AnyObject,Bool}};
use objc2_foundation::{NSArray,NSRange,NSRect,NSString};
use std::sync::{Mutex,atomic::{AtomicBool,AtomicUsize,Ordering}};
use crate::{OcrLine,OcrResult,OcrWord,ScreenCapture,TextReadOptions};

#[link(name="Vision",kind="framework")]
unsafe extern "C" {}
static VISION_JOBS:AtomicUsize=AtomicUsize::new(0);
static ACCURATE_READY:AtomicBool=AtomicBool::new(false);
struct VisionJob;
impl Drop for VisionJob {fn drop(&mut self){VISION_JOBS.fetch_sub(1,Ordering::AcqRel);}}
type CancelSlot=Arc<Mutex<Option<usize>>>;
fn vision_job<T:Send+'static>(control:&RequestControl,timeout_ms:u64,cold:bool,work:impl FnOnce(CancelSlot)->Result<T,EngineError>+Send+'static)->Result<T,EngineError>{
    if VISION_JOBS.fetch_update(Ordering::AcqRel,Ordering::Acquire,|value|(value<2).then_some(value+1)).is_err(){return Err(error("ocr_busy","Two native Vision requests are still running; no further image work was admitted"));}
    let slot:CancelSlot=Arc::new(Mutex::new(None));let worker_slot=slot.clone();
    let (sender,receiver)=std::sync::mpsc::sync_channel(1);
    if std::thread::Builder::new().name("mcu-perception".into()).spawn(move||{
        let _job=VisionJob;
        let result=objc2::rc::autoreleasepool(|_|work(worker_slot.clone()));
        *worker_slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner)=None;
        let _=sender.send(result);
    }).is_err(){VISION_JOBS.fetch_sub(1,Ordering::AcqRel);return Err(error("ocr_failed","Could not start the bounded Vision worker"));}
    let deadline=Instant::now()+std::time::Duration::from_millis(timeout_ms);
    let cancel=||{let slot=slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner);if let Some(pointer)=*slot{
        // SAFETY: the slot lock pins the request until cancellation has returned. VNRequest's
        // documented cancel method may be called while its handler performs on another thread.
        unsafe{let _:()=msg_send![&*(pointer as *const AnyObject),cancel];}
    }};
    loop{
        if let Err(error)=control.check_before_dispatch(){cancel();return Err(error);}
        if Instant::now()>=deadline{if !cold{cancel();}return Err(error(if cold{"ocr_warming_up"}else{"ocr_timeout"},if cold{"The accurate on-device model is still preparing; use fast or read again after preparation"}else{"Native recognition exceeded its bounded deadline; no late result was returned"}));}
        match receiver.recv_timeout(std::time::Duration::from_millis(10)){
            Ok(value)=>{control.check_before_dispatch()?;return value;},
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)=>{},
            Err(_)=>return Err(error("ocr_failed","Native Vision worker exited without a result")),
        }
    }
}
fn object(class:&'static std::ffi::CStr)->Result<Retained<AnyObject>,EngineError>{
    let class=AnyClass::get(class).ok_or_else(||error("ocr_unavailable","Required public Vision class is unavailable"))?;
    Ok(unsafe{msg_send![class,new]})
}
fn vision_perform(image:&CGImage,request:&AnyObject)->Result<(),EngineError>{
    let class=AnyClass::get(c"VNImageRequestHandler").ok_or_else(||error("ocr_unavailable","Vision handler is unavailable"))?;
    let dictionary=object(c"NSDictionary")?;
    let requests=NSArray::from_slice(&[request]);
    unsafe {
        let allocated:Allocated<AnyObject>=msg_send![class,alloc];
        let handler:Retained<AnyObject>=msg_send![allocated,initWithCGImage:image.as_ptr().cast::<objc2_core_graphics::CGImage>(),options:&*dictionary];
        let mut native_error:*mut AnyObject=std::ptr::null_mut();
        let success:Bool=msg_send![&*handler,performRequests:&*requests,error:&mut native_error];
        if !success.as_bool(){return Err(error("ocr_failed","The public Vision request failed on this Mac"));}
    }Ok(())
}
fn vision_bounds(object:&AnyObject)->ElementFrame {
    let box_:NSRect=unsafe{msg_send![object,boundingBox]};
    ElementFrame{x:box_.origin.x,y:1.0-box_.origin.y-box_.size.height,width:box_.size.width,height:box_.size.height}
}
fn normalized_screen(capture:&ScreenCapture,crop:ElementFrame,normalized:ElementFrame)->ElementFrame{
    crate::perception_state::screen_rect(capture.frame,capture.pixel_width,capture.pixel_height,ElementFrame{x:crop.x+normalized.x*crop.width,y:crop.y+normalized.y*crop.height,width:normalized.width*crop.width,height:normalized.height*crop.height})
}
fn stable_text_id(text:&str,frame:ElementFrame,window:ElementFrame)->String{
    let payload=format!("{text}|{}|{}",((frame.x-window.x)/4.0).round() as i64,((frame.y-window.y)/4.0).round() as i64);
    let hash=payload.bytes().fold(0x811c9dc5u32,|state,value|(state^u32::from(value)).wrapping_mul(0x01000193));format!("t{hash:08x}")
}
pub(crate) fn recognize(capture:&ScreenCapture,options:&TextReadOptions,returned_width:u32,returned_height:u32,control:&RequestControl)->Result<OcrResult,EngineError>{
    let started=Instant::now();let cold=options.level=="accurate"&&!ACCURATE_READY.load(Ordering::Acquire);
    let crop=crate::perception_state::pixel_crop(capture.frame,capture.pixel_width,capture.pixel_height,options.region,options.image_region,returned_width,returned_height)?;
    let capture=capture.clone();let options=options.clone();let worker_control=control.clone();
    let result=vision_job(control,options.timeout_ms,cold,move|slot|{
        let image=crop_image(&image(&capture.png,capture.pixel_width,capture.pixel_height)?,crop)?;
        let result=recognize_image(&capture,&image,crop,&options,&slot,&options.level,&worker_control);
        let mut result=match result {
            Ok(value)=>value,
            Err(ref failure) if options.level=="accurate"&&failure.code()=="ocr_failed"=>{let mut value=recognize_image(&capture,&image,crop,&options,&slot,"fast",&worker_control)?;value.fallback=Some("Accurate recognition failed on this Mac; fast recognition was used".into());value},
            Err(error)=>return Err(error),
        };
        result.capture.pixel_width=returned_width;result.capture.pixel_height=returned_height;
        result.capture.pixels_per_point=f64::from(returned_width)/capture.frame.width;result.capture.pixels_per_point_y=f64::from(returned_height)/capture.frame.height;
        result.elapsed_ms=started.elapsed().as_secs_f64()*1000.0;Ok(result)
    })?;
    Ok(result)
}
fn recognize_image(capture:&ScreenCapture,image:&CGImage,crop:ElementFrame,options:&TextReadOptions,slot:&CancelSlot,level:&str,control:&RequestControl)->Result<OcrResult,EngineError>{
    let request=object(c"VNRecognizeTextRequest")?;
    // Keep cancel and request deallocation mutually exclusive, including the error path.
    struct RequestSlot<'a>(&'a CancelSlot);
    impl Drop for RequestSlot<'_>{fn drop(&mut self){*self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)=None;}}
    *slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner)=Some((&*request as *const AnyObject) as usize);
    let _slot_guard=RequestSlot(slot);
    unsafe {
        let _:()=msg_send![&*request,setRevision:3usize];
        let _:()=msg_send![&*request,setRecognitionLevel:if level=="fast"{1isize}else{0isize}];
        let _:()=msg_send![&*request,setUsesLanguageCorrection:Bool::new(options.language_correction)];
        let _:()=msg_send![&*request,setAutomaticallyDetectsLanguage:Bool::new(level=="accurate"&&options.languages.is_empty())];
        if let Some(minimum)=options.min_text_height {let height=(minimum*f64::from(capture.pixel_height)/capture.frame.height/crop.height).min(1.0) as f32;let _:()=msg_send![&*request,setMinimumTextHeight:height];}
        let mut native_error:*mut AnyObject=std::ptr::null_mut();
        let supported:Option<Retained<NSArray<NSString>>>=msg_send![&*request,supportedRecognitionLanguagesAndReturnError:&mut native_error];
        let supported=supported.ok_or_else(||error("unsupported_language","Could not determine supported native recognition languages"))?;
        let supported=supported.iter().map(|value|value.to_string()).collect::<Vec<_>>();
        let mut languages=Vec::new();
        for wanted in &options.languages {
            let matched=supported.iter().find(|value|value.eq_ignore_ascii_case(wanted)).or_else(||supported.iter().find(|value|value.to_lowercase().starts_with(&(wanted.to_lowercase()+"-"))))
                .ok_or_else(||error("unsupported_language","A requested language is unsupported by this Mac's selected recognition model"))?;
            languages.push(NSString::from_str(matched));
        }
        if !languages.is_empty(){let list=NSArray::from_retained_slice(&languages);let _:()=msg_send![&*request,setRecognitionLanguages:&*list];}
    }
    vision_perform(image,&request)?;
    if level=="accurate"{ACCURATE_READY.store(true,Ordering::Release);}
    let observations:Option<Retained<NSArray<AnyObject>>>=unsafe{msg_send![&*request,results]};
    let mut lines=Vec::new();let mut words_total=0usize;
    for observation in observations.iter().flat_map(|values|values.iter()).take(6000){
        let candidates:Retained<NSArray<AnyObject>>=unsafe{msg_send![&*observation,topCandidates:1usize]};
        let Some(candidate)=candidates.firstObject()else{continue;};
        let text:Retained<NSString>=unsafe{msg_send![&*candidate,string]};let text=text.to_string();
        let confidence:f32=unsafe{msg_send![&*candidate,confidence]};
        if text.trim().is_empty()||f64::from(confidence)<options.min_confidence {continue;}
        let bounds=normalized_screen(capture,crop,vision_bounds(&observation));
        if capture.redacted_regions.iter().any(|mask|crate::perception_state::intersects(bounds,*mask)){continue;}
        let mut id=stable_text_id(&text,bounds,capture.frame);let base=id.clone();let mut suffix=2;
        while lines.iter().any(|line:&OcrLine|line.id==id){id=format!("{base}-{suffix}");suffix+=1;}
        let mut words=Vec::new();
        if options.include_words||options.structure {
            let mut utf16_offset=0;let mut start=None;
            for character in text.chars().chain(std::iter::once(' ')) {
                if character.is_whitespace(){if let Some((offset,byte))=start.take(){
                    if words.len()>=100||words_total>=4000{break;}
                    let range=NSRange{location:offset,length:utf16_offset-offset};let mut native_error:*mut AnyObject=std::ptr::null_mut();
                    let box_:Option<Retained<AnyObject>>=unsafe{msg_send![&*candidate,boundingBoxForRange:range,error:&mut native_error]};
                    if let Some(box_)=box_ {let bounds=normalized_screen(capture,crop,vision_bounds(&box_));
                        if !capture.redacted_regions.iter().any(|mask|crate::perception_state::intersects(bounds,*mask)){words.push(OcrWord{id:format!("{id}.{}",words.len()),text:text[byte..text.char_indices().scan(0usize,|state,(at,ch)|{let before=*state;*state+=ch.len_utf16();Some((at,before))}).find(|(_,count)|*count==utf16_offset).map_or(text.len(),|(at,_)|at)].into(),bounds});words_total+=1;}}
                }}else if start.is_none(){let byte=text.char_indices().scan(0usize,|state,(at,ch)|{let before=*state;*state+=ch.len_utf16();Some((at,before))}).find(|(_,count)|*count==utf16_offset).map_or(text.len(),|(at,_)|at);start=Some((utf16_offset,byte));}
                utf16_offset+=character.len_utf16();
            }
        }
        lines.push(OcrLine{id,text:text.chars().take(2000).collect(),confidence:f64::from(confidence),bounds,words});
    }
    lines.sort_by(|a,b|(a.bounds.y+a.bounds.height/2.0).total_cmp(&(b.bounds.y+b.bounds.height/2.0)));
    let mut rows:Vec<Vec<OcrLine>>=Vec::new();
    for line in lines {
        if rows.last().and_then(|row|row.first()).is_some_and(|anchor|((anchor.bounds.y+anchor.bounds.height/2.0)-(line.bounds.y+line.bounds.height/2.0)).abs()<anchor.bounds.height.min(line.bounds.height)/2.0){rows.last_mut().expect("existing row").push(line);}else{rows.push(vec![line]);}
    }
    let lines=rows.into_iter().flat_map(|mut row|{row.sort_by(|a,b|a.bounds.x.total_cmp(&b.bounds.x));row}).collect::<Vec<_>>();
    let mut chars=0;let mut truncated=false;let mut retained=Vec::new();
    for line in lines{if retained.len()>=options.max_lines||chars+line.text.chars().count()>options.max_chars{truncated=true;break;}chars+=line.text.chars().count();retained.push(line);}
    let mut structure=if options.structure{Some(document_layout(image,capture,crop,&retained,control)?)}else{None};
    if truncated{if let Some(structure)=&mut structure{structure["truncated"]=serde_json::json!(true);}}
    if !options.include_words{for line in &mut retained{line.words.clear();}}
    let blank=perception_uniform(image);
    Ok(OcrResult{capture:crate::perception::OcrCaptureGeometry{window_id:capture.window_id,bounds:capture.frame,pixel_width:capture.pixel_width,pixel_height:capture.pixel_height,source_pixel_width:capture.pixel_width,source_pixel_height:capture.pixel_height,pixels_per_point:f64::from(capture.pixel_width)/capture.frame.width,pixels_per_point_y:f64::from(capture.pixel_height)/capture.frame.height},engine:"VNRecognizeTextRequest".into(),level:level.into(),lines:retained,truncated,blank_capture:blank,fallback:None,structure,elapsed_ms:0.0})
}

fn perception_uniform(image:&CGImage)->bool{
    let mut context=CGContext::create_bitmap_context(None,16,16,8,64,&CGColorSpace::create_device_rgb(),core_graphics::base::kCGImageAlphaPremultipliedLast|core_graphics::base::kCGBitmapByteOrder32Big);
    let area=CGRect::new(&CGPoint::new(0.0,0.0),&CGSize::new(16.0,16.0));context.set_rgb_fill_color(1.0,1.0,1.0,1.0);context.fill_rect(area);context.draw_image(area,image);
    let pixels=context.data();(0..3).all(|channel|{let mut low=255u8;let mut high=0u8;for pixel in pixels.chunks_exact(4){low=low.min(pixel[channel]);high=high.max(pixel[channel]);}high.saturating_sub(low)<=6})
}
