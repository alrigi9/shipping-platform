'use strict';
(()=>{
 // Keep the bottom navigation clear of the phone keyboard.
 const viewport=window.visualViewport;
 const update=()=>{const focused=document.activeElement,editing=focused&&/^(INPUT|TEXTAREA|SELECT)$/.test(focused.tagName);document.body.classList.toggle('keyboard-open',!!editing&&!!viewport&&window.innerHeight-viewport.height>140);};
 viewport?.addEventListener('resize',update);
 document.addEventListener('focusin',update);
 document.addEventListener('focusout',()=>requestAnimationFrame(update));
})();
