(function () {
    'use strict';

    const TARGET_MAX_DIM = 3840;
    const FLOW_W = 160;
    const FLOW_H = 90;
    const MAX_FLOW_SHIFT_TEXELS = 9.0; // Max block search radius in flow-grid texels
    const SOURCE_ALREADY_60_MS = 20.0; // Skip FG if source frame interval < 20ms (~>=50fps)

    const VERT_SRC = `#version 300 es
    precision highp float;
    out vec2 vUv;
    void main() {
        vec2 pos = vec2(
            (gl_VertexID == 1) ? 3.0 : -1.0,
            (gl_VertexID == 2) ? 3.0 : -1.0
        );
        vUv = pos * 0.5 + 0.5;
        gl_Position = vec4(pos, 0.0, 1.0);
    }`;

    // Simple passthrough / copy shader
    const PASSTHROUGH_FRAG = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uTex;
    out vec4 fragColor;
    void main() {
        fragColor = vec4(texture(uTex, vUv).rgb, 1.0);
    }`;

    // Pass 1A: 2-stage coarse-to-fine dense block-matching optical flow (160x90)
    // Encodes flow.x/flow.y in RG (0.5 = zero motion) and confidence in B.
    const FLOW_EST_FRAG = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uPrev;
    uniform sampler2D uCurr;
    uniform vec2 uFlowTexel;
    uniform float uMaxShift;
    out vec4 fragColor;

    float luma(vec3 c) {
        return dot(c, vec3(0.299, 0.587, 0.114));
    }

    float patchError(vec2 uv, vec2 shift) {
        float err = 0.0;
        vec2 stepUv = uFlowTexel;
        for (int j = -1; j <= 1; j++) {
            for (int i = -1; i <= 1; i++) {
                vec2 off = vec2(float(i), float(j)) * stepUv;
                vec2 pUv = clamp(uv + off - shift, vec2(0.0), vec2(1.0));
                vec2 cUv = clamp(uv + off + shift, vec2(0.0), vec2(1.0));
                float lp = luma(texture(uPrev, pUv).rgb);
                float lc = luma(texture(uCurr, cUv).rgb);
                err += abs(lp - lc);
            }
        }
        return err / 9.0;
    }

    void main() {
        float bestErr = patchError(vUv, vec2(0.0));
        vec2 bestVec = vec2(0.0);

        // Coarse search (5x5 grid with step 3 flow texels -> half-shift +/- 6 -> full +/- 12)
        for (int dy = -2; dy <= 2; dy++) {
            for (int dx = -2; dx <= 2; dx++) {
                if (dx == 0 && dy == 0) continue;
                vec2 cand = vec2(float(dx), float(dy)) * 3.0;
                float e = patchError(vUv, cand * uFlowTexel * 0.5) + 0.004;
                if (e < bestErr) {
                    bestErr = e;
                    bestVec = cand;
                }
            }
        }

        // Fine search (3x3 around coarse optimum)
        vec2 coarse = bestVec;
        for (int dy = -1; dy <= 1; dy++) {
            for (int dx = -1; dx <= 1; dx++) {
                if (dx == 0 && dy == 0) continue;
                vec2 cand = clamp(coarse + vec2(float(dx), float(dy)), vec2(-uMaxShift), vec2(uMaxShift));
                float e = patchError(vUv, cand * uFlowTexel * 0.5) + 0.002;
                if (e < bestErr) {
                    bestErr = e;
                    bestVec = cand;
                }
            }
        }

        // Confidence drops sharply on scene cuts / occlusions / high residual error
        float conf = 1.0 - smoothstep(0.05, 0.20, bestErr);
        vec2 flowNorm = clamp(bestVec / uMaxShift, vec2(-1.0), vec2(1.0)) * 0.5 + 0.5;
        fragColor = vec4(flowNorm, conf, 1.0);
    }`;

    // Pass 1B: Confidence-weighted 3x3 smoothing of motion vectors
    const FLOW_SMOOTH_FRAG = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uFlow;
    uniform vec2 uFlowTexel;
    out vec4 fragColor;

    void main() {
        vec2 sumVec = vec2(0.0);
        float sumW = 0.0;
        float centerConf = texture(uFlow, vUv).b;
        for (int j = -1; j <= 1; j++) {
            for (int i = -1; i <= 1; i++) {
                vec2 off = vec2(float(i), float(j)) * uFlowTexel;
                vec3 f = texture(uFlow, clamp(vUv + off, vec2(0.0), vec2(1.0))).rgb;
                float spatialW = (i == 0 && j == 0) ? 2.0 : ((i == 0 || j == 0) ? 1.2 : 0.7);
                float w = spatialW * (0.05 + f.b);
                sumVec += f.rg * w;
                sumW += w;
            }
        }
        vec2 avgVec = sumW > 0.0 ? (sumVec / sumW) : vec2(0.5);
        fragColor = vec4(avgVec, centerConf, 1.0);
    }`;

    // Pass 1C: Bidirectional motion-compensated frame synthesis with scene-cut fallback
    const INTERP_FRAG = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uPrev;
    uniform sampler2D uCurr;
    uniform sampler2D uFlow;
    uniform vec2 uFlowTexel;
    uniform float uMaxShift;
    uniform float uAlpha;
    out vec4 fragColor;

    void main() {
        vec3 fData = texture(uFlow, vUv).rgb;
        vec2 flowTexels = (fData.rg * 2.0 - 1.0) * uMaxShift;
        vec2 flowUv = flowTexels * uFlowTexel;
        float conf = fData.b;

        vec2 uvPrev = clamp(vUv - flowUv * uAlpha, vec2(0.0), vec2(1.0));
        vec2 uvCurr = clamp(vUv + flowUv * (1.0 - uAlpha), vec2(0.0), vec2(1.0));

        vec3 cPrev = texture(uPrev, uvPrev).rgb;
        vec3 cCurr = texture(uCurr, uvCurr).rgb;
        vec3 nearest = (uAlpha < 0.5) ? texture(uPrev, vUv).rgb : texture(uCurr, vUv).rgb;

        float diff = length(cPrev - cCurr);
        float blendValid = conf * (1.0 - smoothstep(0.18, 0.42, diff));
        vec3 warped = mix(cPrev, cCurr, uAlpha);
        vec3 outColor = mix(nearest, warped, blendValid);
        fragColor = vec4(outColor, 1.0);
    }`;

    // Anime4K Pass 2A: Gradient-guided outline darkening & line restoration
    const ANIME_LINES_FRAG = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uTex;
    uniform vec2 uTexel;
    out vec4 fragColor;

    float luma(vec3 c) {
        return dot(c, vec3(0.299, 0.587, 0.114));
    }

    void main() {
        vec3 c  = texture(uTex, vUv).rgb;
        vec3 n  = texture(uTex, vUv + vec2(0.0,  uTexel.y)).rgb;
        vec3 s  = texture(uTex, vUv + vec2(0.0, -uTexel.y)).rgb;
        vec3 e  = texture(uTex, vUv + vec2( uTexel.x, 0.0)).rgb;
        vec3 w  = texture(uTex, vUv + vec2(-uTexel.x, 0.0)).rgb;

        float lc = luma(c);
        float ln = luma(n);
        float ls = luma(s);
        float le = luma(e);
        float lw = luma(w);

        float gradX = le - lw;
        float gradY = ln - ls;
        float gradMag = clamp(length(vec2(gradX, gradY)) * 1.35, 0.0, 1.0);

        // Gently push pixels along the gradient toward the brighter/darker side of ink lines
        float avgN = 0.25 * (ln + ls + le + lw);
        float darkLine = clamp((avgN - lc) * 2.2, 0.0, 1.0);
        vec3 outCol = c;

        // Subtle line thinning / darkening on detected strokes without touching flat cel fills
        float strength = 0.32 * gradMag;
        if (darkLine > 0.05) {
            outCol -= vec3(darkLine * strength * 0.42);
        } else {
            vec2 dir = normalize(vec2(gradX, gradY) + vec2(1e-5));
            vec3 sampleA = texture(uTex, vUv + dir * uTexel * 0.75).rgb;
            vec3 sampleB = texture(uTex, vUv - dir * uTexel * 0.75).rgb;
            vec3 hi = max(max(c, max(n, s)), max(e, w));
            vec3 lo = min(min(c, min(n, s)), min(e, w));
            vec3 sharp = c + (c - 0.5 * (sampleA + sampleB)) * (0.28 * gradMag);
            outCol = clamp(sharp, lo, hi);
        }

        fragColor = vec4(clamp(outCol, 0.0, 1.0), 1.0);
    }`;

    // Anime4K Pass 2B: 16-tap Catmull-Rom bicubic upscale with edge-aware sharpening & anti-ringing
    const ANIME_UPSCALE_FRAG = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uTex;
    uniform vec2 uSrcSize;
    uniform vec2 uSrcTexel;
    out vec4 fragColor;

    vec4 cubicWeights(float f) {
        float f2 = f * f;
        float f3 = f2 * f;
        return vec4(
            -0.5 * f3 + f2 - 0.5 * f,
             1.5 * f3 - 2.5 * f2 + 1.0,
            -1.5 * f3 + 2.0 * f2 + 0.5 * f,
             0.5 * f3 - 0.5 * f2
        );
    }

    float luma(vec3 c) {
        return dot(c, vec3(0.299, 0.587, 0.114));
    }

    void main() {
        vec2 coord = vUv * uSrcSize - 0.5;
        vec2 base = floor(coord);
        vec2 frac = coord - base;

        vec4 wx = cubicWeights(frac.x);
        vec4 wy = cubicWeights(frac.y);

        vec3 color = vec3(0.0);
        vec3 minC = vec3(1.0);
        vec3 maxC = vec3(0.0);

        for (int j = -1; j <= 2; j++) {
            float wY = (j == -1) ? wy.x : ((j == 0) ? wy.y : ((j == 1) ? wy.z : wy.w));
            for (int i = -1; i <= 2; i++) {
                float wX = (i == -1) ? wx.x : ((i == 0) ? wx.y : ((i == 1) ? wx.z : wx.w));
                vec2 sUv = clamp((base + vec2(float(i), float(j)) + 0.5) * uSrcTexel, vec2(0.0), vec2(1.0));
                vec3 s = texture(uTex, sUv).rgb;
                color += s * (wX * wY);
                if (i >= 0 && i <= 1 && j >= 0 && j <= 1) {
                    minC = min(minC, s);
                    maxC = max(maxC, s);
                }
            }
        }

        // Anti-ringing clamp against local 2x2 neighborhood
        vec3 baseCol = clamp(color, minC, maxC);

        // Crisp drawn-line finishing pass
        vec3 blur = (
            texture(uTex, clamp(vUv + vec2( uSrcTexel.x * 0.5, 0.0), vec2(0.0), vec2(1.0))).rgb +
            texture(uTex, clamp(vUv + vec2(-uSrcTexel.x * 0.5, 0.0), vec2(0.0), vec2(1.0))).rgb +
            texture(uTex, clamp(vUv + vec2(0.0,  uSrcTexel.y * 0.5), vec2(0.0), vec2(1.0))).rgb +
            texture(uTex, clamp(vUv + vec2(0.0, -uSrcTexel.y * 0.5), vec2(0.0), vec2(1.0))).rgb
        ) * 0.25;

        float edge = clamp(abs(luma(baseCol) - luma(blur)) * 3.5, 0.0, 1.0);
        vec3 finalCol = baseCol + (baseCol - blur) * mix(0.18, 0.48, edge);
        fragColor = vec4(clamp(finalCol, minC, maxC), 1.0);
    }`;

    // AMD FSR 1.0 inspired Pass 2A: Edge-Adaptive Spatial Upsampling (12-tap EASU)
    const FSR_EASU_FRAG = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uTex;
    uniform vec2 uSrcSize;
    uniform vec2 uSrcTexel;
    out vec4 fragColor;

    float luma(vec3 c) {
        return dot(c, vec3(0.299, 0.587, 0.114));
    }

    // Fast Lanczos2-like lobe approximation
    float fsrWeight(float d2, float lob) {
        float w = 0.4 * d2 - 1.0;
        w = max(0.0, w);
        float w2 = w * w;
        float r = max(0.0, 1.0 - lob * d2);
        return w2 * r;
    }

    void main() {
        vec2 pp = vUv * uSrcSize - 0.5;
        vec2 fp = floor(pp);
        vec2 f = pp - fp;

        vec2 p0 = (fp + 0.5) * uSrcTexel;

        // 12-tap cross-plus-corners neighborhood (matching FSR EASU footprint)
        vec3 b = texture(uTex, clamp(p0 + vec2( 0.0, -1.0) * uSrcTexel, vec2(0.0), vec2(1.0))).rgb;
        vec3 c = texture(uTex, clamp(p0 + vec2( 1.0, -1.0) * uSrcTexel, vec2(0.0), vec2(1.0))).rgb;
        vec3 e = texture(uTex, clamp(p0 + vec2(-1.0,  0.0) * uSrcTexel, vec2(0.0), vec2(1.0))).rgb;
        vec3 fC = texture(uTex, clamp(p0 + vec2( 0.0,  0.0) * uSrcTexel, vec2(0.0), vec2(1.0))).rgb;
        vec3 g = texture(uTex, clamp(p0 + vec2( 1.0,  0.0) * uSrcTexel, vec2(0.0), vec2(1.0))).rgb;
        vec3 h = texture(uTex, clamp(p0 + vec2( 2.0,  0.0) * uSrcTexel, vec2(0.0), vec2(1.0))).rgb;
        vec3 i = texture(uTex, clamp(p0 + vec2(-1.0,  1.0) * uSrcTexel, vec2(0.0), vec2(1.0))).rgb;
        vec3 j = texture(uTex, clamp(p0 + vec2( 0.0,  1.0) * uSrcTexel, vec2(0.0), vec2(1.0))).rgb;
        vec3 k = texture(uTex, clamp(p0 + vec2( 1.0,  1.0) * uSrcTexel, vec2(0.0), vec2(1.0))).rgb;
        vec3 l = texture(uTex, clamp(p0 + vec2( 2.0,  1.0) * uSrcTexel, vec2(0.0), vec2(1.0))).rgb;
        vec3 n = texture(uTex, clamp(p0 + vec2( 0.0,  2.0) * uSrcTexel, vec2(0.0), vec2(1.0))).rgb;
        vec3 o = texture(uTex, clamp(p0 + vec2( 1.0,  2.0) * uSrcTexel, vec2(0.0), vec2(1.0))).rgb;

        float bL = luma(b), cL = luma(c), eL = luma(e), fL = luma(fC);
        float gL = luma(g), hL = luma(h), iL = luma(i), jL = luma(j);
        float kL = luma(k), lL = luma(l), nL = luma(n), oL = luma(o);

        // Edge direction and length across the 2x2 center block
        vec2 dir = vec2(0.0);
        float len = 0.0;

        float dcX = gL - eL;
        float dcY = jL - bL;
        float lenX = max(abs(gL - fL), abs(fL - eL));
        float lenY = max(abs(jL - fL), abs(fL - bL));
        float wF = (1.0 - f.x) * (1.0 - f.y);
        dir += vec2(dcX, dcY) * wF;
        len += clamp(abs(dcX) / max(lenX, 1e-4), 0.0, 1.0) * wF;
        len += clamp(abs(dcY) / max(lenY, 1e-4), 0.0, 1.0) * wF;

        float wG = f.x * (1.0 - f.y);
        dir += vec2(hL - fL, kL - cL) * wG;
        float wJ = (1.0 - f.x) * f.y;
        dir += vec2(kL - iL, nL - fL) * wJ;
        float wK = f.x * f.y;
        dir += vec2(lL - jL, oL - gL) * wK;

        float dirLen = length(dir);
        dir = (dirLen > 1e-4) ? (dir / dirLen) : vec2(1.0, 0.0);
        float stretch = clamp(len * 0.5, 0.0, 1.0);
        float aniso = mix(1.0, 2.0, stretch);
        float lob = mix(0.5, 0.25, stretch);

        vec2 dirPerp = vec2(-dir.y, dir.x);
        vec3 acc = vec3(0.0);
        float wSum = 0.0;

        vec2 offsets[12] = vec2[12](
            vec2( 0.0, -1.0), vec2( 1.0, -1.0),
            vec2(-1.0,  0.0), vec2( 0.0,  0.0), vec2( 1.0,  0.0), vec2( 2.0,  0.0),
            vec2(-1.0,  1.0), vec2( 0.0,  1.0), vec2( 1.0,  1.0), vec2( 2.0,  1.0),
            vec2( 0.0,  2.0), vec2( 1.0,  2.0)
        );
        vec3 colors[12] = vec3[12](b, c, e, fC, g, h, i, j, k, l, n, o);

        for (int idx = 0; idx < 12; idx++) {
            vec2 d = offsets[idx] - f;
            float dx = dot(d, dir) * aniso;
            float dy = dot(d, dirPerp) / max(aniso * 0.75, 1.0);
            float d2 = dx * dx + dy * dy;
            float w = fsrWeight(d2, lob);
            acc += colors[idx] * w;
            wSum += w;
        }

        vec3 outCol = (wSum > 1e-5) ? (acc / wSum) : fC;
        vec3 min4 = min(min(fC, g), min(j, k));
        vec3 max4 = max(max(fC, g), max(j, k));
        fragColor = vec4(clamp(outCol, min4, max4), 1.0);
    }`;

    // AMD FSR 1.0 Pass 2B: Robust Contrast Adaptive Sharpening (RCAS)
    const FSR_RCAS_FRAG = `#version 300 es
    precision highp float;
    in vec2 vUv;
    uniform sampler2D uTex;
    uniform vec2 uTexel;
    uniform float uSharpness;
    out vec4 fragColor;

    float luma(vec3 c) {
        return dot(c, vec3(0.299, 0.587, 0.114));
    }

    void main() {
        vec3 b = texture(uTex, clamp(vUv + vec2(0.0, -uTexel.y), vec2(0.0), vec2(1.0))).rgb;
        vec3 d = texture(uTex, clamp(vUv + vec2(-uTexel.x, 0.0), vec2(0.0), vec2(1.0))).rgb;
        vec3 e = texture(uTex, vUv).rgb;
        vec3 f = texture(uTex, clamp(vUv + vec2( uTexel.x, 0.0), vec2(0.0), vec2(1.0))).rgb;
        vec3 h = texture(uTex, clamp(vUv + vec2(0.0,  uTexel.y), vec2(0.0), vec2(1.0))).rgb;

        float bL = luma(b);
        float dL = luma(d);
        float eL = luma(e);
        float fL = luma(f);
        float hL = luma(h);

        float mnL = min(min(bL, dL), min(fL, min(hL, eL)));
        float mxL = max(max(bL, dL), max(fL, max(hL, eL)));

        // Automatic RCAS lobe limit preventing highlight/shadow clipping
        float hitMin = mnL / max(4.0 * mxL, 1e-4);
        float hitMax = (1.0 - mxL) / max(4.0 * mnL - 4.0, -1e-4);
        float lobeRgb = max(-hitMin, hitMax);
        float lobe = max(-0.1875, min(lobeRgb, 0.0)) * (1.0 - uSharpness);

        vec3 col = (b * lobe + d * lobe + f * lobe + h * lobe + e) / (4.0 * lobe + 1.0);
        vec3 mnC = min(min(b, d), min(f, min(h, e)));
        vec3 mxC = max(max(b, d), max(f, max(h, e)));
        fragColor = vec4(clamp(col, mnC, mxC), 1.0);
    }`;

    function compileShader(gl, type, source) {
        const shader = gl.createShader(type);
        if (!shader) return null;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
            console.warn('[VideoEnhancer] Shader compile error:', gl.getShaderInfoLog(shader));
            gl.deleteShader(shader);
            return null;
        }
        return shader;
    }

    function createProgram(gl, fragSrc) {
        const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
        const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
        if (!vs || !fs) return null;
        const prog = gl.createProgram();
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
            console.warn('[VideoEnhancer] Program link error:', gl.getProgramInfoLog(prog));
            gl.deleteProgram(prog);
            return null;
        }
        return prog;
    }

    function createTexture(gl, width, height) {
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        if (width > 0 && height > 0) {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        }
        return tex;
    }

    function createFbo(gl, width, height) {
        const tex = createTexture(gl, width, height);
        const fbo = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return { fbo, tex, width, height };
    }

    function ensureFbo(gl, target, width, height) {
        if (target && target.width === width && target.height === height) return target;
        if (target) {
            gl.deleteFramebuffer(target.fbo);
            gl.deleteTexture(target.tex);
        }
        return createFbo(gl, width, height);
    }

    function createVideoEnhancer({
        canvas,
        video,
        mode = 'fsr',
        initialUpscale = true,
        initialFg = true,
        onStateChange = null
    } = {}) {
        let upscaleEnabled = Boolean(initialUpscale);
        let fgEnabled = Boolean(initialFg);
        let active = false;
        let supported = false;
        let rafId = null;
        let vfcId = null;
        let usingCanvas = false;

        let srcW = 0;
        let srcH = 0;
        let outW = 0;
        let outH = 0;

        let prevTex = null;
        let currTex = null;
        let flowFboA = null;
        let flowFboB = null;
        let interpFbo = null;
        let midFbo = null;
        let easuFbo = null;

        let haveFrame = false;
        let haveTwoFrames = false;
        let flowDirty = false;
        let lastCapturedMediaTime = -1;
        let lastFrameArrivedMs = 0;
        let estFrameMs = 33.33; // Default ~30fps until measured

        const gl = canvas ? canvas.getContext('webgl2', {
            alpha: false,
            antialias: false,
            depth: false,
            stencil: false,
            powerPreference: 'high-performance',
            desynchronized: true
        }) : null;

        let programs = null;
        let uniforms = null;
        let vao = null;

        function initGl() {
            if (!gl || !video || !canvas) return false;
            try {
                const passthrough = createProgram(gl, PASSTHROUGH_FRAG);
                const flowEst = createProgram(gl, FLOW_EST_FRAG);
                const flowSmooth = createProgram(gl, FLOW_SMOOTH_FRAG);
                const interp = createProgram(gl, INTERP_FRAG);
                const animeLines = createProgram(gl, ANIME_LINES_FRAG);
                const animeUpscale = createProgram(gl, ANIME_UPSCALE_FRAG);
                const fsrEasu = createProgram(gl, FSR_EASU_FRAG);
                const fsrRcas = createProgram(gl, FSR_RCAS_FRAG);

                if (!passthrough || !flowEst || !flowSmooth || !interp || !animeLines || !animeUpscale || !fsrEasu || !fsrRcas) {
                    return false;
                }

                programs = { passthrough, flowEst, flowSmooth, interp, animeLines, animeUpscale, fsrEasu, fsrRcas };
                uniforms = {
                    passthrough: { uTex: gl.getUniformLocation(passthrough, 'uTex') },
                    flowEst: {
                        uPrev: gl.getUniformLocation(flowEst, 'uPrev'),
                        uCurr: gl.getUniformLocation(flowEst, 'uCurr'),
                        uFlowTexel: gl.getUniformLocation(flowEst, 'uFlowTexel'),
                        uMaxShift: gl.getUniformLocation(flowEst, 'uMaxShift')
                    },
                    flowSmooth: {
                        uFlow: gl.getUniformLocation(flowSmooth, 'uFlow'),
                        uFlowTexel: gl.getUniformLocation(flowSmooth, 'uFlowTexel')
                    },
                    interp: {
                        uPrev: gl.getUniformLocation(interp, 'uPrev'),
                        uCurr: gl.getUniformLocation(interp, 'uCurr'),
                        uFlow: gl.getUniformLocation(interp, 'uFlow'),
                        uFlowTexel: gl.getUniformLocation(interp, 'uFlowTexel'),
                        uMaxShift: gl.getUniformLocation(interp, 'uMaxShift'),
                        uAlpha: gl.getUniformLocation(interp, 'uAlpha')
                    },
                    animeLines: {
                        uTex: gl.getUniformLocation(animeLines, 'uTex'),
                        uTexel: gl.getUniformLocation(animeLines, 'uTexel')
                    },
                    animeUpscale: {
                        uTex: gl.getUniformLocation(animeUpscale, 'uTex'),
                        uSrcSize: gl.getUniformLocation(animeUpscale, 'uSrcSize'),
                        uSrcTexel: gl.getUniformLocation(animeUpscale, 'uSrcTexel')
                    },
                    fsrEasu: {
                        uTex: gl.getUniformLocation(fsrEasu, 'uTex'),
                        uSrcSize: gl.getUniformLocation(fsrEasu, 'uSrcSize'),
                        uSrcTexel: gl.getUniformLocation(fsrEasu, 'uSrcTexel')
                    },
                    fsrRcas: {
                        uTex: gl.getUniformLocation(fsrRcas, 'uTex'),
                        uTexel: gl.getUniformLocation(fsrRcas, 'uTexel'),
                        uSharpness: gl.getUniformLocation(fsrRcas, 'uSharpness')
                    }
                };

                vao = gl.createVertexArray();
                flowFboA = createFbo(gl, FLOW_W, FLOW_H);
                flowFboB = createFbo(gl, FLOW_W, FLOW_H);
                gl.disable(gl.DEPTH_TEST);
                gl.disable(gl.BLEND);
                gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
                return true;
            } catch (err) {
                console.warn('[VideoEnhancer] WebGL2 init failed:', err);
                return false;
            }
        }

        supported = initGl();

        if (canvas) {
            canvas.addEventListener('webglcontextlost', (e) => {
                e.preventDefault();
                supported = false;
                showNativeVideo();
                notifyState();
            });
        }

        function notifyState() {
            if (typeof onStateChange === 'function') {
                onStateChange(getState());
            }
        }

        function showNativeVideo() {
            usingCanvas = false;
            if (canvas) canvas.style.display = 'none';
            if (video) video.classList.remove('video-webgl-source');
        }

        function showCanvas() {
            if (!supported || !canvas || !video) return;
            usingCanvas = true;
            video.classList.add('video-webgl-source');
            canvas.style.display = 'block';
        }

        function computeTargetSize(vw, vh) {
            const dpr = Math.min(window.devicePixelRatio || 1, 2);
            const screenW = Math.max(1, Math.round(window.innerWidth * dpr));
            const screenH = Math.max(1, Math.round(window.innerHeight * dpr));
            const fileAR = vw / vh;
            const screenAR = screenW / screenH;

            let tw;
            let th;
            if (fileAR > screenAR) {
                tw = screenW;
                th = Math.max(1, Math.round(screenW / fileAR));
            } else {
                th = screenH;
                tw = Math.max(1, Math.round(screenH * fileAR));
            }

            // Ensure target resolution is at least source resolution (don't blur down small videos unnecessarily)
            const curMax = Math.max(tw, th);
            const srcMax = Math.max(vw, vh);
            if (curMax < srcMax) {
                tw = vw;
                th = vh;
            }

            // Clamp to 4K max
            const finalMax = Math.max(tw, th);
            if (finalMax > TARGET_MAX_DIM) {
                const scale = TARGET_MAX_DIM / finalMax;
                tw = Math.max(1, Math.round(tw * scale));
                th = Math.max(1, Math.round(th * scale));
            }

            return { width: tw, height: th };
        }

        function ensureSourceTextures(vw, vh) {
            if (srcW === vw && srcH === vh && prevTex && currTex) return;
            srcW = vw;
            srcH = vh;
            if (prevTex) gl.deleteTexture(prevTex);
            if (currTex) gl.deleteTexture(currTex);
            prevTex = createTexture(gl, vw, vh);
            currTex = createTexture(gl, vw, vh);
            interpFbo = ensureFbo(gl, interpFbo, vw, vh);
            if (mode === 'anime') {
                midFbo = ensureFbo(gl, midFbo, vw, vh);
            }
            haveFrame = false;
            haveTwoFrames = false;
            flowDirty = false;
        }

        function ensureOutputSize(vw, vh) {
            const target = upscaleEnabled ? computeTargetSize(vw, vh) : { width: vw, height: vh };
            if (outW !== target.width || outH !== target.height || canvas.width !== target.width || canvas.height !== target.height) {
                outW = target.width;
                outH = target.height;
                canvas.width = outW;
                canvas.height = outH;
            }
            if (mode === 'fsr' && upscaleEnabled && Math.max(vw, vh) < TARGET_MAX_DIM) {
                easuFbo = ensureFbo(gl, easuFbo, outW, outH);
            }
        }

        function resetMotion() {
            haveFrame = false;
            haveTwoFrames = false;
            flowDirty = false;
            lastCapturedMediaTime = -1;
            lastFrameArrivedMs = 0;
        }

        function drawQuad() {
            gl.bindVertexArray(vao);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        }

        function captureCurrentFrame(nowMs, mediaTime) {
            const vw = video.videoWidth;
            const vh = video.videoHeight;
            if (!vw || !vh || video.readyState < 2) return false;

            ensureSourceTextures(vw, vh);

            if (lastCapturedMediaTime >= 0) {
                if (mediaTime < lastCapturedMediaTime - 0.08) {
                    // Loop wrap or backward seek
                    haveFrame = false;
                    haveTwoFrames = false;
                    flowDirty = false;
                } else {
                    const deltaSec = mediaTime - lastCapturedMediaTime;
                    if (deltaSec <= 0.002) {
                        return false; // Duplicate frame
                    }
                    if (deltaSec <= 0.25) {
                        const deltaMs = deltaSec * 1000.0;
                        estFrameMs = Math.max(16.0, Math.min(125.0, estFrameMs * 0.8 + deltaMs * 0.2));
                    } else {
                        // Forward seek / large stall
                        haveFrame = false;
                        haveTwoFrames = false;
                        flowDirty = false;
                    }
                }
            }

            // Ping-pong previous and current source textures
            if (haveFrame) {
                const tmp = prevTex;
                prevTex = currTex;
                currTex = tmp;
                haveTwoFrames = true;
                flowDirty = true;
            } else {
                haveFrame = true;
                haveTwoFrames = false;
                flowDirty = false;
            }

            gl.bindTexture(gl.TEXTURE_2D, currTex);
            try {
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
            } catch (e) {
                return false;
            }

            lastCapturedMediaTime = mediaTime;
            lastFrameArrivedMs = nowMs;
            return true;
        }

        function runOpticalFlow() {
            // Pass 1A: estimate optical flow
            gl.bindFramebuffer(gl.FRAMEBUFFER, flowFboA.fbo);
            gl.viewport(0, 0, FLOW_W, FLOW_H);
            gl.useProgram(programs.flowEst);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, prevTex);
            gl.uniform1i(uniforms.flowEst.uPrev, 0);
            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, currTex);
            gl.uniform1i(uniforms.flowEst.uCurr, 1);
            gl.uniform2f(uniforms.flowEst.uFlowTexel, 1.0 / FLOW_W, 1.0 / FLOW_H);
            gl.uniform1f(uniforms.flowEst.uMaxShift, MAX_FLOW_SHIFT_TEXELS);
            drawQuad();

            // Pass 1B: smooth optical flow
            gl.bindFramebuffer(gl.FRAMEBUFFER, flowFboB.fbo);
            gl.viewport(0, 0, FLOW_W, FLOW_H);
            gl.useProgram(programs.flowSmooth);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, flowFboA.tex);
            gl.uniform1i(uniforms.flowSmooth.uFlow, 0);
            gl.uniform2f(uniforms.flowSmooth.uFlowTexel, 1.0 / FLOW_W, 1.0 / FLOW_H);
            drawQuad();

            flowDirty = false;
        }

        function renderFrame(nowMs) {
            if (!active || !supported) return;

            if (document.hidden) {
                rafId = requestAnimationFrame(renderFrame);
                return;
            }

            const vw = video.videoWidth;
            const vh = video.videoHeight;
            if (!vw || !vh || video.readyState < 2) {
                rafId = requestAnimationFrame(renderFrame);
                return;
            }

            const srcAlready4k = Math.max(vw, vh) >= TARGET_MAX_DIM;
            const srcAlready60 = estFrameMs < SOURCE_ALREADY_60_MS;
            const shouldUpscale = upscaleEnabled && !srcAlready4k;
            const shouldFg = fgEnabled && !srcAlready60;

            if (!shouldUpscale && !shouldFg) {
                if (usingCanvas) showNativeVideo();
                rafId = requestAnimationFrame(renderFrame);
                return;
            }

            if (!usingCanvas) showCanvas();

            // Fallback polling for browsers without requestVideoFrameCallback
            if (typeof video.requestVideoFrameCallback !== 'function') {
                captureCurrentFrame(nowMs, video.currentTime || 0);
            } else if (!haveFrame) {
                captureCurrentFrame(nowMs, video.currentTime || 0);
            }

            if (!haveFrame) {
                rafId = requestAnimationFrame(renderFrame);
                return;
            }

            ensureOutputSize(vw, vh);

            // Choose source texture (raw currTex or optical-flow interpolated frame)
            let inputTex = currTex;
            if (shouldFg && haveTwoFrames && !video.paused) {
                if (flowDirty) {
                    runOpticalFlow();
                }
                const alpha = Math.max(0.0, Math.min(1.0, (nowMs - lastFrameArrivedMs) / Math.max(estFrameMs, 16.0)));
                if (alpha > 0.04 && alpha < 0.96) {
                    gl.bindFramebuffer(gl.FRAMEBUFFER, interpFbo.fbo);
                    gl.viewport(0, 0, srcW, srcH);
                    gl.useProgram(programs.interp);
                    gl.activeTexture(gl.TEXTURE0);
                    gl.bindTexture(gl.TEXTURE_2D, prevTex);
                    gl.uniform1i(uniforms.interp.uPrev, 0);
                    gl.activeTexture(gl.TEXTURE1);
                    gl.bindTexture(gl.TEXTURE_2D, currTex);
                    gl.uniform1i(uniforms.interp.uCurr, 1);
                    gl.activeTexture(gl.TEXTURE2);
                    gl.bindTexture(gl.TEXTURE_2D, flowFboB.tex);
                    gl.uniform1i(uniforms.interp.uFlow, 2);
                    gl.uniform2f(uniforms.interp.uFlowTexel, 1.0 / FLOW_W, 1.0 / FLOW_H);
                    gl.uniform1f(uniforms.interp.uMaxShift, MAX_FLOW_SHIFT_TEXELS);
                    gl.uniform1f(uniforms.interp.uAlpha, alpha);
                    drawQuad();
                    inputTex = interpFbo.tex;
                }
            }

            // Upscale or passthrough to display canvas
            if (shouldUpscale && mode === 'anime') {
                midFbo = ensureFbo(gl, midFbo, srcW, srcH);
                // Pass 2A: Anime4K line darkening/restoration at source resolution
                gl.bindFramebuffer(gl.FRAMEBUFFER, midFbo.fbo);
                gl.viewport(0, 0, srcW, srcH);
                gl.useProgram(programs.animeLines);
                gl.activeTexture(gl.TEXTURE0);
                gl.bindTexture(gl.TEXTURE_2D, inputTex);
                gl.uniform1i(uniforms.animeLines.uTex, 0);
                gl.uniform2f(uniforms.animeLines.uTexel, 1.0 / srcW, 1.0 / srcH);
                drawQuad();

                // Pass 2B: Bicubic upscale + edge sharpening to display resolution
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                gl.viewport(0, 0, outW, outH);
                gl.useProgram(programs.animeUpscale);
                gl.activeTexture(gl.TEXTURE0);
                gl.bindTexture(gl.TEXTURE_2D, midFbo.tex);
                gl.uniform1i(uniforms.animeUpscale.uTex, 0);
                gl.uniform2f(uniforms.animeUpscale.uSrcSize, srcW, srcH);
                gl.uniform2f(uniforms.animeUpscale.uSrcTexel, 1.0 / srcW, 1.0 / srcH);
                drawQuad();
            } else if (shouldUpscale && mode === 'fsr') {
                easuFbo = ensureFbo(gl, easuFbo, outW, outH);
                // Pass 2A: AMD FSR EASU to output resolution
                gl.bindFramebuffer(gl.FRAMEBUFFER, easuFbo.fbo);
                gl.viewport(0, 0, outW, outH);
                gl.useProgram(programs.fsrEasu);
                gl.activeTexture(gl.TEXTURE0);
                gl.bindTexture(gl.TEXTURE_2D, inputTex);
                gl.uniform1i(uniforms.fsrEasu.uTex, 0);
                gl.uniform2f(uniforms.fsrEasu.uSrcSize, srcW, srcH);
                gl.uniform2f(uniforms.fsrEasu.uSrcTexel, 1.0 / srcW, 1.0 / srcH);
                drawQuad();

                // Pass 2B: AMD FSR RCAS sharpening
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                gl.viewport(0, 0, outW, outH);
                gl.useProgram(programs.fsrRcas);
                gl.activeTexture(gl.TEXTURE0);
                gl.bindTexture(gl.TEXTURE_2D, easuFbo.tex);
                gl.uniform1i(uniforms.fsrRcas.uTex, 0);
                gl.uniform2f(uniforms.fsrRcas.uTexel, 1.0 / outW, 1.0 / outH);
                gl.uniform1f(uniforms.fsrRcas.uSharpness, 0.25);
                drawQuad();
            } else {
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                gl.viewport(0, 0, outW, outH);
                gl.useProgram(programs.passthrough);
                gl.activeTexture(gl.TEXTURE0);
                gl.bindTexture(gl.TEXTURE_2D, inputTex);
                gl.uniform1i(uniforms.passthrough.uTex, 0);
                drawQuad();
            }

            rafId = requestAnimationFrame(renderFrame);
        }

        function onVideoFrame(now, metadata) {
            if (!active || !supported) return;
            captureCurrentFrame(now, metadata && typeof metadata.mediaTime === 'number' ? metadata.mediaTime : (video.currentTime || 0));
            if (active && typeof video.requestVideoFrameCallback === 'function') {
                vfcId = video.requestVideoFrameCallback(onVideoFrame);
            }
        }

        function attach() {
            if (!supported) {
                showNativeVideo();
                return;
            }
            if (active) {
                resetMotion();
                return;
            }
            active = true;
            resetMotion();
            if (typeof video.requestVideoFrameCallback === 'function') {
                vfcId = video.requestVideoFrameCallback(onVideoFrame);
            }
            rafId = requestAnimationFrame(renderFrame);
            notifyState();
        }

        function detach() {
            active = false;
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
            if (vfcId !== null && typeof video.cancelVideoFrameCallback === 'function') {
                try { video.cancelVideoFrameCallback(vfcId); } catch (e) {}
                vfcId = null;
            }
            resetMotion();
            showNativeVideo();
            notifyState();
        }

        function setUpscale(enabled) {
            upscaleEnabled = Boolean(enabled);
            if (!upscaleEnabled && !fgEnabled) {
                showNativeVideo();
            }
            notifyState();
        }

        function setFg(enabled) {
            fgEnabled = Boolean(enabled);
            resetMotion();
            if (!upscaleEnabled && !fgEnabled) {
                showNativeVideo();
            }
            notifyState();
        }

        function resize() {
            if (active && supported && video.videoWidth > 0 && video.videoHeight > 0) {
                ensureOutputSize(video.videoWidth, video.videoHeight);
            }
        }

        function getState() {
            return {
                supported,
                active,
                usingCanvas,
                mode,
                upscaleEnabled,
                fgEnabled,
                outW,
                outH,
                estFps: estFrameMs > 0 ? Math.round(1000 / estFrameMs) : 0
            };
        }

        return {
            attach,
            detach,
            resetMotion,
            setUpscale,
            setFg,
            resize,
            getState
        };
    }

    window.createVideoEnhancer = createVideoEnhancer;
})();
