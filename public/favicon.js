(() => {
    const SIZE = 64;
    const RADIUS = 14;
    let canvas = null;
    let ctx = null;

    function roundedRectPath(context, x, y, w, h, r) {
        context.beginPath();
        context.moveTo(x + r, y);
        context.lineTo(x + w - r, y);
        context.quadraticCurveTo(x + w, y, x + w, y + r);
        context.lineTo(x + w, y + h - r);
        context.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
        context.lineTo(x + r, y + h);
        context.quadraticCurveTo(x, y + h, x, y + h - r);
        context.lineTo(x, y + r);
        context.quadraticCurveTo(x, y, x + r, y);
        context.closePath();
    }

    function getSourceDimensions(sourceEl) {
        if (!sourceEl) return { w: 0, h: 0 };
        if (sourceEl.naturalWidth && sourceEl.naturalHeight) {
            return { w: sourceEl.naturalWidth, h: sourceEl.naturalHeight };
        }
        if (sourceEl.videoWidth && sourceEl.videoHeight) {
            return { w: sourceEl.videoWidth, h: sourceEl.videoHeight };
        }
        return { w: 0, h: 0 };
    }

    window.updateDynamicFavicon = function updateDynamicFavicon(sourceEl, opts = {}) {
        const { w: srcW, h: srcH } = getSourceDimensions(sourceEl);
        if (!srcW || !srcH) return;

        if (!canvas) {
            canvas = document.createElement('canvas');
            canvas.width = SIZE;
            canvas.height = SIZE;
            ctx = canvas.getContext('2d');
        }
        if (!ctx) return;

        const blurPx = typeof opts.blurPx === 'number' ? opts.blurPx : 6;
        const borderColor = opts.borderColor || 'rgba(255,255,255,0.22)';

        try {
            ctx.clearRect(0, 0, SIZE, SIZE);
            ctx.save();
            roundedRectPath(ctx, 1, 1, SIZE - 2, SIZE - 2, RADIUS);
            ctx.clip();

            ctx.fillStyle = '#0e0e16';
            ctx.fillRect(0, 0, SIZE, SIZE);

            const overscan = blurPx > 0 ? 1.12 : 1.0;
            const scale = Math.max((SIZE * overscan) / srcW, (SIZE * overscan) / srcH);
            const drawW = srcW * scale;
            const drawH = srcH * scale;
            const drawX = (SIZE - drawW) / 2;
            const drawY = (SIZE - drawH) / 2;

            ctx.filter = blurPx > 0
                ? `blur(${blurPx}px) saturate(1.2)`
                : 'saturate(1.15)';
            ctx.drawImage(sourceEl, drawX, drawY, drawW, drawH);
            ctx.filter = 'none';
            ctx.restore();

            ctx.save();
            roundedRectPath(ctx, 1, 1, SIZE - 2, SIZE - 2, RADIUS);
            ctx.strokeStyle = borderColor;
            ctx.lineWidth = 2;
            ctx.stroke();
            ctx.restore();

            let link = document.getElementById('dynamic-favicon') || document.querySelector('link[rel*="icon"]');
            if (!link) {
                link = document.createElement('link');
                link.id = 'dynamic-favicon';
                link.rel = 'icon';
                document.head.appendChild(link);
            }
            link.type = 'image/png';
            link.href = canvas.toDataURL('image/png');
        } catch (err) {
            // Keep existing fallback icon if canvas export fails
        }
    };
})();
