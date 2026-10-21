// Renderer-only readback. Event records contain event classes, never submitted characters.
export const rustTypeTextD2Page = `<!doctype html><meta charset="utf-8">
<title>Rust typed text Chromium fixture</title>
<style>body{font:18px system-ui;margin:24px}input,textarea,[contenteditable]{display:block;width:440px;margin:16px 0;padding:12px;border:2px solid #777}textarea{height:110px}[contenteditable]{min-height:90px}</style>
<h1>Rust typed text Chromium fixture</h1>
<input id="one" aria-label="Chromium one-line input" autocomplete="off">
<textarea id="multi" aria-label="Chromium multiline editor"></textarea>
<div id="edit" contenteditable="true" role="textbox" aria-label="Chromium content editor"></div>
<button id="button">Other control</button>
<script>
const one=document.getElementById('one'), multi=document.getElementById('multi'), edit=document.getElementById('edit');
const events=[];
for(const name of ['beforeinput','input','keydown','keyup','focusin','focusout']) {
  document.addEventListener(name,e=>{
    events.push({type:name,id:e.target.id||'',trusted:e.isTrusted,focused:document.activeElement&&document.activeElement.id,hasFocus:document.hasFocus(),inputType:e.inputType||'',dataUnits:typeof e.data==='string'?e.data.length:0,code:e.code||''});
    if(events.length>500)events.shift();
  },true);
}
window.__reset=(id='one')=>{one.value='';multi.value='';edit.textContent='';events.length=0;document.getElementById(id).focus();return window.__state()};
window.__state=()=>({one:one.value,multi:multi.value,edit:edit.textContent,active:document.activeElement&&document.activeElement.id,hasFocus:document.hasFocus(),events:events.slice(),oneSelection:{start:one.selectionStart,end:one.selectionEnd},multiSelection:{start:multi.selectionStart,end:multi.selectionEnd}});
</script>`;
