/**
 * Inline `<head>` script that tracks the active input modality (`keyboard` vs `pointer`) on
 * `<html data-input-modality>` so CSS `:focus-visible` outlines remain visible for keyboard
 * navigation and stay hidden after pointer/touch interactions.
 *
 * Bare modifier keys (`Control`, `Shift`, `Meta`) and accelerator chords (`Ctrl+…`, `Meta+…`,
 * or `Alt+…` outside macOS) do not switch modality to `keyboard` because they commonly occur
 * during window/tab switching.
 */
export const INPUT_MODALITY_SCRIPT = `
(function () {
  var docEl = document.documentElement;
  var macPlatform = /^Mac/.test(navigator.platform || '');
  var IGNORED_KEYS = { Control: 1, Shift: 1, Meta: 1 };
  function applyModality(mode) {
    if (docEl.getAttribute('data-input-modality') !== mode) {
      docEl.setAttribute('data-input-modality', mode);
    }
  }
  function handleKey(event) {
    if (event.metaKey || event.ctrlKey || (!macPlatform && event.altKey) || IGNORED_KEYS[event.key]) {
      return;
    }
    applyModality('keyboard');
  }
  function handlePointer() {
    applyModality('pointer');
  }
  document.addEventListener('keydown', handleKey, true);
  document.addEventListener('keyup', handleKey, true);
  document.addEventListener('pointerdown', handlePointer, true);
  document.addEventListener('mousedown', handlePointer, true);
})();
`;
