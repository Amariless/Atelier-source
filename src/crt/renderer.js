// El recorrido de dibujo de cool-retro-term sobre un lienzo 2D cualquiera: resplandor y rastro (burn-in) del
// contenido, pantalla (curvatura, separación de color, brillo, reflejo), y encima ruido, líneas, parpadeo y marco.
//
// Basado en ShaderTerminal.qml, BurnInEffect.qml, TerminalFrame.qml y TimeManager.qml.
// Copyright (c) 2013-2021 Filippo Scognamiglio — https://github.com/Swordfish90/cool-retro-term
// Versión modificada: reescrito en TypeScript/WebGL2 para Sonora y luego para Atelier, diciembre de 2026.
// Licencia GPL-3.0-or-later; sin ninguna garantía. Texto completo en el archivo LICENSE.
(() => {
const { deriveGeometry, deriveProfile } = window.AtelierCrt;
const { BLUR_FRAG, BURN_IN_FRAG, DYNAMIC_FRAG, DYNAMIC_VERT, FRAME_FRAG, QUAD_VERT, STATIC_FRAG } = window.AtelierCrt.shaders;
function createCrtRenderer(canvas, onReady) {
  const context = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false });
  if (!context) return null;
  const gl = context;
  let profile;
  let derived;
  let geometry = { screenCurvature: 0, frameSize: 0 };
  let cssW = 1;
  let cssH = 1;
  let programs = null;
  let source = null;
  let bloom = null;
  let burn = null;
  let screen = null;
  let frame = null;
  let noise = null;
  let lastUpdate = 0;
  let prevLastUpdate = 0;
  let disposed = false;
  let built = "";
  let frameDirty = true;
  let screenDirty = true;
  function compile(type, code) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, code);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
      throw new Error(`Sombreador CRT: ${gl.getShaderInfoLog(shader)}`);
    }
    return shader;
  }
  function link(vert, frag) {
    const program = gl.createProgram();
    const shaders = [compile(gl.VERTEX_SHADER, vert), compile(gl.FRAGMENT_SHADER, frag)];
    for (const shader of shaders) gl.attachShader(program, shader);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
      throw new Error(`Sombreador CRT: ${gl.getProgramInfoLog(program)}`);
    }
    for (const shader of shaders) gl.deleteShader(shader);
    return { program, uniforms: new Map() };
  }
  function buildPrograms() {
    for (const p of Object.values(programs ?? {})) gl.deleteProgram(p.program);
    const flag = (on) => on ? 1 : 0;
    const head = (defines) => `#version 300 es
${Object.entries(defines).map(([k, v]) => `#define ${k} ${v}
`).join("")}`;
    const dynamic = head({
      CRT_RASTER_MODE: profile.rasterization,
      CRT_BURN_IN: flag(profile.burnIn > 0),
      CRT_DISPLAY_FRAME: flag(derived.frameEnabled),
      CRT_CHROMA: flag(profile.chromaColor > 0)
    });
    const screenHead = head({
      CRT_RGB_SHIFT: flag(profile.rgbShift > 0),
      CRT_BLOOM: flag(profile.bloom > 0),
      CRT_FRAME_SHININESS: flag(derived.frameShininess > 0),
      CRT_CURVATURE: flag(profile.screenCurvature > 0 || profile.frameSize > 0)
    });
    programs = {
      dynamic: link(DYNAMIC_VERT, dynamic + DYNAMIC_FRAG),
      static: link(QUAD_VERT, screenHead + STATIC_FRAG),
      burn: link(QUAD_VERT, `#version 300 es
${BURN_IN_FRAG}`),
      frame: link(QUAD_VERT, `#version 300 es
${FRAME_FRAG}`),
      blur: link(QUAD_VERT, `#version 300 es
${BLUR_FRAG}`)
    };
  }
  function texture(wrap) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    return tex;
  }
  function target(w, h, wrap = gl.CLAMP_TO_EDGE) {
    const tex = texture(wrap);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return { tex, fbo, w, h };
  }
  function free(...targets) {
    for (const t of targets) {
      if (!t) continue;
      gl.deleteTexture(t.tex);
      gl.deleteFramebuffer(t.fbo);
    }
  }
  function pass(p, out, textures, values) {
    gl.useProgram(p.program);
    const location = (name) => {
      let loc = p.uniforms.get(name);
      if (loc === void 0) p.uniforms.set(name, loc = gl.getUniformLocation(p.program, name));
      return loc;
    };
    Object.entries(textures).forEach(([name, tex], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(location(name), unit);
    });
    for (const [name, value] of Object.entries(values)) {
      const loc = location(name);
      if (typeof value === "number") gl.uniform1f(loc, value);
      else if (value.length === 2) gl.uniform2fv(loc, value);
      else gl.uniform3fv(loc, value);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, out?.fbo ?? null);
    gl.viewport(0, 0, out?.w ?? canvas.width, out?.h ?? canvas.height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  function loadNoise() {
    const image = new Image();
    image.onload = () => {
      void createImageBitmap(image, { premultiplyAlpha: "none", colorSpaceConversion: "none" }).then((bitmap) => {
        if (disposed) return;
        noise = texture(gl.REPEAT);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
        onReady();
      });
    };
    image.src = "crt/noise.png";
  }
  loadNoise();
  function drawFrame() {
    if (!programs || !frame) return;
    pass(programs.frame, frame, {}, {
      screenCurvature: geometry.screenCurvature,
      frameSize: geometry.frameSize,
      frameColor: derived.frameColor,
      screenRadius: derived.screenRadius,
      viewportSize: [cssW, cssH],
      ambientLight: profile.ambientLight,
      frameShininess: derived.frameShininess
    });
    frameDirty = false;
  }
  function drawScreen() {
    if (!programs || !source || !bloom || !screen) return;
    pass(programs.static, screen, { source: source.tex, bloomSource: bloom[0].tex }, {
      screenCurvature: geometry.screenCurvature,
      frameSize: geometry.frameSize,
      rgbShift: profile.rgbShift * (4 / cssW) * 0.75,
      frameShininess: derived.frameShininess,
      screen_brightness: derived.brightness,
      bloom: derived.bloom
    });
    screenDirty = false;
  }
  return {
    setProfile(next) {
      profile = next;
      derived = deriveProfile(next);
      geometry = deriveGeometry(next, cssW, cssH);
      frameDirty = screenDirty = true;
      const parts = [
        next.rasterization,
        next.burnIn > 0,
        next.chromaColor > 0,
        next.rgbShift > 0,
        next.bloom > 0,
        derived.frameEnabled,
        derived.frameShininess > 0,
        next.screenCurvature > 0 || next.frameSize > 0
      ].join();
      if (parts === built) return;
      built = parts;
      buildPrograms();
      lastUpdate = prevLastUpdate = 0;
      if (burn) {
        for (const t of burn) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
          gl.clear(gl.COLOR_BUFFER_BIT);
        }
      }
    },
    resize(width, height, dpr) {
      cssW = width;
      cssH = height;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      geometry = deriveGeometry(profile, cssW, cssH);
      free(screen, frame);
      screen = target(canvas.width, canvas.height);
      frame = target(canvas.width, canvas.height);
      frameDirty = screenDirty = true;
    },
    update(content, time) {
      if (!programs) return;
      const { width: w, height: h } = content;
      if (!source || source.w !== w || source.h !== h) {
        free(source, ...bloom ?? [], ...burn ?? []);
        source = target(w, h, gl.REPEAT);
        const bw = Math.max(1, Math.round(w / 4));
        const bh = Math.max(1, Math.round(h / 4));
        bloom = [target(bw, bh, gl.REPEAT), target(bw, bh, gl.REPEAT)];
        burn = [target(w, h), target(w, h)];
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, source.tex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, content);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      if (profile.bloom > 0 || derived.frameShininess > 0) {
        const [a, b] = bloom;
        pass(programs.blur, a, { source: source.tex }, { texelStep: [0, 0] });
        for (let i = 0; i < 2; i++) {
          pass(programs.blur, b, { source: a.tex }, { texelStep: [1 / a.w, 0] });
          pass(programs.blur, a, { source: b.tex }, { texelStep: [0, 1 / a.h] });
        }
      }
      if (profile.burnIn > 0) {
        if (time > lastUpdate) {
          prevLastUpdate = lastUpdate;
          lastUpdate = time;
        }
        const [previous, next] = burn;
        pass(programs.burn, next, { txt_source: source.tex, burnInSource: previous.tex }, {
          burnInLastUpdate: lastUpdate,
          prevLastUpdate,
          burnInTime: derived.burnInTime
        });
        burn = [next, previous];
      }
      screenDirty = true;
    },
    draw(time) {
      if (!programs || !noise || !source || !burn) return;
      if (frameDirty) drawFrame();
      const dot = canvas.height >= 600 ? 4 : 3;
      if (screenDirty) drawScreen();
      pass(
        programs.dynamic,
        null,
        { noiseSource: noise, screenBuffer: screen.tex, burnInSource: burn[0].tex, frameSource: frame.tex },
        {
          time,
          fontColor: derived.fontColor,
          backgroundColor: derived.backgroundColor,
          virtualResolution: [canvas.width / dot, canvas.height / dot],
          // Solo se apagan si una línea baja de 2 píxeles (se verían interferencias).
          rasterizationIntensity: smoothstep(1, 2, dot * profile.scanlineSpacing),
          burnInLastUpdate: lastUpdate,
          burnInTime: derived.burnInTime,
          staticNoise: profile.staticNoise,
          screenCurvature: geometry.screenCurvature,
          glowingLine: derived.glowingLine,
          chromaColor: profile.chromaColor,
          jitterDisplacement: [7e-3 * profile.jitter, 2e-3 * profile.jitter],
          jitter: profile.jitter,
          horizontalSync: profile.horizontalSync,
          horizontalSyncStrength: derived.horizontalSyncStrength,
          flickering: profile.flickering,
          scaleNoiseSize: [cssW / 512, cssH / 512],
          frameSize: geometry.frameSize,
          bloom: derived.bloom,
          scanlineIntensity: profile.scanlineIntensity,
          scanlineSpacing: profile.scanlineSpacing,
          sweepThickness: profile.sweepThickness,
          sweepSpeed: profile.sweepSpeed,
          sweepDirection: profile.sweepUp ? -1 : 1,
          fadeIntensity: profile.fadeIntensity,
          fadeCurve: profile.fadeCurve
        }
      );
    },
    toContent(u, v) {
      const size = 1 + geometry.frameSize * 2;
      const x = u * size - geometry.frameSize;
      const y = v * size - geometry.frameSize;
      const cx = x - 0.5;
      const cy = y - 0.5;
      const d = (cx * cx + cy * cy) * geometry.screenCurvature;
      return [x + cx * (1 + d) * d, y + cy * (1 + d) * d];
    },
    dispose() {
      disposed = true;
      free(source, screen, frame, ...bloom ?? [], ...burn ?? []);
      for (const p of Object.values(programs ?? {})) gl.deleteProgram(p.program);
      if (noise) gl.deleteTexture(noise);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
  };
}
function smoothstep(min, max, value) {
  const x = Math.max(0, Math.min(1, (value - min) / (max - min)));
  return x * x * (3 - 2 * x);
}
window.AtelierCrt.createRenderer = createCrtRenderer;
})();
