import { bindViewportFit } from './viewport-fit.js';

/** Open the one modal (replacing any other) sized to the visible viewport. Returns { wrap, close }. */
export function openModal(innerHtml, diagnostics) {
    const old = document.getElementById('cab_modal');
    if (old) (old._cabClose ?? (() => old.remove()))();

    const wrap = document.createElement('div');
    wrap.id = 'cab_modal';
    diagnostics?.noteOpen?.();
    wrap.innerHTML = innerHtml;
    document.body.appendChild(wrap);

    // Match the *visible* viewport (mobile address bar / keyboard shrink it),
    // so the dialog — and its close button — can never sit off-screen.
    const stopFitting = bindViewportFit(wrap);
    const onKey = e => { if (e.key === 'Escape' && !document.getElementById('cab_confirm')) close(); };
    document.addEventListener('keydown', onKey);
    function close() {
        diagnostics?.noteClose?.();
        stopFitting();
        document.removeEventListener('keydown', onKey);
        wrap.remove();
    }

    wrap._cabClose = close;
    // Ignore a backdrop click right after opening: it belongs to the tap that opened the dialog.
    const openedAt = Date.now();
    wrap.addEventListener('click', e => { if (e.target === wrap && Date.now() - openedAt > 450) close(); });
    wrap.querySelector('.cab_close')?.addEventListener('click', close);
    return { wrap, close };
}

/**
 * In-app confirmation sheet (replaces window.confirm, which misbehaves or blocks in iOS WKWebView /
 * TauriTavern). Sits above #cab_modal without closing it, sizes to visualViewport, ignores backdrop
 * clicks for 450 ms after opening, and intercepts Escape before the modal underneath.
 */
export function confirmSheet(message, { title, okLabel, cancelLabel = 'ยกเลิก', danger = false } = {}) {
    return new Promise(resolve => {
        const prev = document.getElementById('cab_confirm');
        if (prev) prev._cabFinish?.(false);

        const wrap = document.createElement('div');
        wrap.id = 'cab_confirm';
        wrap.setAttribute('role', 'dialog');
        wrap.setAttribute('aria-modal', 'true');

        const dialog = document.createElement('div');
        dialog.className = 'cab_confirm_dialog';

        const head = document.createElement('div');
        head.className = 'cab_head';
        const heading = document.createElement('b');
        heading.textContent = title || (danger ? 'ยืนยันการลบ' : 'ยืนยัน');
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'cab_close menu_button fa-solid fa-xmark';
        closeBtn.title = 'ปิด';
        closeBtn.setAttribute('aria-label', 'ปิด');
        head.append(heading, closeBtn);

        const body = document.createElement('div');
        body.className = 'cab_confirm_body';
        body.textContent = String(message ?? '');

        const actions = document.createElement('div');
        actions.className = 'cab_confirm_actions';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'menu_button cab_confirm_cancel';
        cancelBtn.textContent = cancelLabel;
        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = `menu_button cab_confirm_ok ${danger ? 'cab_confirm_danger' : 'cab_confirm_primary'}`;
        okBtn.textContent = okLabel || (danger ? 'ลบ' : 'ยืนยัน');
        actions.append(cancelBtn, okBtn);

        dialog.append(head, body, actions);
        wrap.appendChild(dialog);
        document.body.appendChild(wrap);

        // Passive touchstart enables :active press feedback on iOS WebKit.
        wrap.addEventListener('touchstart', () => {}, { passive: true });

        const stopFitting = bindViewportFit(wrap);

        let settled = false;
        function finish(result) {
            if (settled) return;
            settled = true;
            stopFitting();
            document.removeEventListener('keydown', onKey, true);
            wrap.remove();
            resolve(!!result);
        }
        const onKey = e => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopImmediatePropagation();
                finish(false);
            }
        };
        document.addEventListener('keydown', onKey, true);
        wrap._cabFinish = finish;

        const openedAt = Date.now();
        wrap.addEventListener('click', e => { if (e.target === wrap && Date.now() - openedAt > 450) finish(false); });
        closeBtn.addEventListener('click', () => finish(false));
        cancelBtn.addEventListener('click', () => finish(false));
        okBtn.addEventListener('click', () => finish(true));
    });
}
