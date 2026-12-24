/** Fit a fixed overlay to the visible viewport. Call the returned function on close. */
export function bindViewportFit(wrap, host = window) {
    const vv = host.visualViewport;
    const fit = () => {
        wrap.style.top = `${vv ? vv.offsetTop : 0}px`;
        wrap.style.left = `${vv ? vv.offsetLeft : 0}px`;
        wrap.style.width = `${vv ? vv.width : host.innerWidth}px`;
        wrap.style.height = `${vv ? vv.height : host.innerHeight}px`;
    };
    fit();
    vv?.addEventListener('resize', fit);
    vv?.addEventListener('scroll', fit);
    host.addEventListener('resize', fit);
    return () => {
        vv?.removeEventListener('resize', fit);
        vv?.removeEventListener('scroll', fit);
        host.removeEventListener('resize', fit);
    };
}
