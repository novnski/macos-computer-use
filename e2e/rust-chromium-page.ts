// Local fixture source for Rust native Chromium pointer E2E. CDP only reads its state.
export const rustChromiumPointerPage = `<!doctype html><meta charset="utf-8"><title>Rust Chromium Pointer</title>
<style>body{font:18px system-ui;margin:24px}#scroller{width:360px;height:180px;overflow:auto;border:2px solid #666}#content{width:1400px;height:3200px;background:linear-gradient(#def,#fed)}#drag{width:360px;height:180px;border:2px dashed #639;margin-top:16px;user-select:none}</style>
<h2>Rust Chromium pointer fixture</h2><div id="scroller" role="region" tabindex="0" aria-label="Rust probe scroller"><div id="content">scroll content</div></div><div id="drag" role="button" tabindex="0" aria-label="Rust drag target">drag target</div>
<script>
const log=[]; const scroller=document.getElementById('scroller'); const drag=document.getElementById('drag');
const rec=e=>{log.push({type:e.type,deltaX:e.deltaX||0,deltaY:e.deltaY||0,x:e.clientX,y:e.clientY,button:e.button,buttons:e.buttons,focus:document.hasFocus(),trusted:e.isTrusted});if(log.length>300)log.shift()};
for(const type of ['wheel','pointerdown','pointermove','pointerup','mousedown','mousemove','mouseup'])addEventListener(type,rec,true);
window.__state=()=>({x:scroller.scrollLeft,y:scroller.scrollTop,log:log.slice(),focus:document.hasFocus(),vis:document.visibilityState,dragRect:drag.getBoundingClientRect().toJSON()});
window.__place=(x,y)=>{log.length=0;scroller.scrollLeft=x;scroller.scrollTop=y;return true};
window.__clear=()=>{log.length=0;return true};
</script>`;
