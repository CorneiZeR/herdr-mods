// Herdr drops a pointer-leave while the last pointer position it knows is inside the element. That position is stale
//  after a press on the element (GPUI counts a pressed element as not hovered and sends the leave on the next move
//  inside it) and after a quick exit from the window (an exit does not move it), so the element stays hovered. The
//  element that is hovered watches every pointer move in the window instead and lets go once one lands outside it.
//  https://github.com/herdrdev/herdr-app/blob/4e6c8b3b3a146925aeae9069d4c06d328c2c44a1/crates/herdr-shell/src/materialize.rs#L2796-L2808
//  https://github.com/herdrdev/herdr-app/blob/4e6c8b3b3a146925aeae9069d4c06d328c2c44a1/vendor/gpui-pre/src/elements/div.rs#L3278-L3300

/** @param {import("gpui-kit").MouseMoveEvent} e */
export const inside = (e) => e.local_position.x >= 0 && e.local_position.y >= 0 && e.local_position.x < e.bounds.width && e.local_position.y < e.bounds.height;
