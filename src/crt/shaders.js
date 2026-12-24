// Sombreadores CRT de cool-retro-term.
//
// Copyright (c) 2013-2021 Filippo Scognamiglio
// https://github.com/Swordfish90/cool-retro-term
//
// Este archivo forma parte de Atelier y es una versión modificada: se portó de GLSL 4.40 (Qt) a GLSL ES 3.00
// (WebGL2) en diciembre de 2026. Las variantes que Qt compilaba aparte se eligen aquí con #define.
// Origen: cool-retro-term 2.0.0-beta2 con los ajustes de líneas y fundido del formato de perfil versión 2
// (scanlineIntensity, scanlineSpacing, sweepThickness/Speed/Direction, fadeIntensity y fadeCurve).
// Licencia GPL-3.0-or-later: puedes redistribuirlo y modificarlo bajo sus términos; se distribuye SIN
// NINGUNA GARANTÍA. El texto completo está en el archivo LICENSE del repositorio.
(() => {
const QUAD_VERT = `#version 300 es
uniform float uFlip;
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = p;
  gl_Position = vec4(p.x * 2.0 - 1.0, (p.y * 2.0 - 1.0) * (uFlip > 0.5 ? -1.0 : 1.0), 0.0, 1.0);
}`;
const DYNAMIC_VERT = `#version 300 es
precision highp float;
uniform float time;
uniform float flickering;
uniform float horizontalSync;
uniform float horizontalSyncStrength;
uniform sampler2D noiseSource;
out vec2 vUv;
out float vBrightness;
out float vDistortionScale;
out float vDistortionFreq;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = p;
  vec2 coords = vec2(fract(time / 2.048), fract(time / 1048.576));
  vec4 initialNoiseTexel = texture(noiseSource, coords);
  vBrightness = 1.0 + (initialNoiseTexel.g - 0.5) * flickering;
  float randval = horizontalSyncStrength - initialNoiseTexel.r;
  vDistortionScale = step(0.0, randval) * randval * horizontalSyncStrength * horizontalSync;
  vDistortionFreq = mix(4.0, 40.0, initialNoiseTexel.g) * step(0.0, horizontalSync);
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}`;
const DISTORT = `
vec2 distortCoordinates(vec2 coords) {
  vec2 paddedCoords = coords * (vec2(1.0) + frameSize * 2.0) - frameSize;
  vec2 cc = (paddedCoords - vec2(0.5));
  float dist = dot(cc, cc) * screenCurvature;
  return (paddedCoords + cc * (1.0 + dist) * dist);
}`;
const DYNAMIC_FRAG = `
precision highp float;
in vec2 vUv;
in float vBrightness;
in float vDistortionScale;
in float vDistortionFreq;
out vec4 fragColor;

uniform float time;
uniform vec3 fontColor;
uniform vec3 backgroundColor;
uniform vec2 virtualResolution;
uniform float rasterizationIntensity;
uniform float burnInLastUpdate;
uniform float burnInTime;
uniform float staticNoise;
uniform float screenCurvature;
uniform float glowingLine;
uniform float chromaColor;
uniform vec2 jitterDisplacement;
uniform float jitter;
uniform float flickering;
uniform vec2 scaleNoiseSize;
uniform float frameSize;
uniform float bloom;
uniform float scanlineIntensity;
uniform float scanlineSpacing;
uniform float sweepThickness;
uniform float sweepSpeed;
uniform float sweepDirection;
uniform float fadeIntensity;
uniform float fadeCurve;

uniform sampler2D noiseSource;
uniform sampler2D screenBuffer;
uniform sampler2D burnInSource;
uniform sampler2D frameSource;

float rgb2grey(vec3 v) { return dot(v, vec3(0.21, 0.72, 0.04)); }
${DISTORT}

vec3 applyRasterization(vec2 screenCoords, vec3 texel, vec2 virtualRes, float intensity) {
#if CRT_RASTER_MODE == 0 || CRT_RASTER_MODE == 4
  return texel;
#else
  if (intensity <= 0.0) return texel;
  // Cambio de Sonora: con el resplandor, lo brillante pasaba de 1 y la rejilla desaparecía justo ahí.
  texel = min(texel, vec3(1.15));
  const float INTENSITY = 0.30;
  const float BRIGHTBOOST = 0.30;
#if CRT_RASTER_MODE == 1
  vec3 pixelHigh = ((1.0 + BRIGHTBOOST) - (0.2 * texel)) * texel;
  vec3 pixelLow = ((1.0 - INTENSITY) + (0.1 * texel)) * texel;
  vec2 coords = fract(screenCoords * virtualRes / scanlineSpacing) * 2.0 - vec2(1.0);
  float mask = 1.0 - abs(coords.y);
  return mix(texel, mix(pixelLow, pixelHigh, mask), intensity);
#elif CRT_RASTER_MODE == 2
  vec3 pixelHigh = ((1.0 + BRIGHTBOOST) - (0.2 * texel)) * texel;
  vec3 pixelLow = ((1.0 - INTENSITY) + (0.1 * texel)) * texel;
  vec2 coords = fract(screenCoords * virtualRes / scanlineSpacing) * 2.0 - vec2(1.0);
  coords = coords * coords;
  float mask = 1.0 - coords.x - coords.y;
  return mix(texel, mix(pixelLow, pixelHigh, mask), intensity);
#else
  const float SUBPIXELS = 3.0;
  vec3 offsets = vec3(3.141592654) * vec3(0.5, 0.5 - 2.0 / 3.0, 0.5 - 4.0 / 3.0);
  vec2 omega = vec2(3.141592654) * vec2(2.0) * virtualRes;
  vec2 angle = screenCoords * omega;
  vec3 xfactors = (SUBPIXELS + sin(angle.x + offsets)) / (SUBPIXELS + 1.0);
  vec3 result = texel * xfactors;
  vec3 pixelHigh = ((1.0 + BRIGHTBOOST) - (0.2 * result)) * result;
  vec3 pixelLow = ((1.0 - INTENSITY) + (0.1 * result)) * result;
  vec2 coords = fract(screenCoords * virtualRes / scanlineSpacing) * 2.0 - vec2(1.0);
  float mask = 1.0 - abs(coords.y);
  return mix(texel, mix(pixelLow, pixelHigh, mask), intensity);
#endif
#endif
}

float randomPass(vec2 coords) {
  float y = sweepDirection > 0.0 ? coords.y : virtualResolution.y - coords.y;
  return fract(smoothstep(-sweepThickness, 0.0, y - (virtualResolution.y + sweepThickness) * fract(time * sweepSpeed)));
}

vec3 convertWithChroma(vec3 inColor) {
#if CRT_CHROMA == 1
  float grey = rgb2grey(inColor);
  float denom = max(grey, 0.0001);
  vec3 foregroundColor = mix(fontColor, inColor * fontColor / denom, chromaColor);
  return mix(backgroundColor, foregroundColor, grey);
#else
  return mix(backgroundColor, fontColor, rgb2grey(inColor));
#endif
}

void main() {
  vec2 cc = vec2(0.5) - vUv;
  float distance_ = length(cc);
  vec2 staticCoords = distortCoordinates(vUv);
  vec2 coords = vUv;

  float dst = sin((coords.y + time) * vDistortionFreq);
  coords.x += dst * vDistortionScale;

  vec4 noiseTexel = texture(noiseSource, scaleNoiseSize * coords + vec2(fract(time / 0.051), fract(time / 0.237)));
  vec2 txt_coords = coords + (noiseTexel.ba - vec2(0.5)) * jitterDisplacement * jitter;

  float color = 0.0001;
  color += noiseTexel.a * staticNoise * (1.0 - distance_ * 1.3);
  color += randomPass(coords * virtualResolution) * glowingLine;

#if CRT_DISPLAY_FRAME == 1
  vec4 frameColor = texture(frameSource, vUv);
  color *= (1.0 - frameColor.a);
#endif

  vec3 txt_color = texture(screenBuffer, txt_coords).rgb;
  float bloomScale = 1.0 + max(bloom, 0.0);
  txt_color *= bloomScale;

#if CRT_BURN_IN == 1
  vec4 txt_blur = texture(burnInSource, staticCoords);
  float blurDecay = clamp((time - burnInLastUpdate) * burnInTime, 0.0, 1.0);
  blurDecay = pow(blurDecay, fadeCurve);
  vec3 burnInColor = 0.65 * fadeIntensity * (txt_blur.rgb - vec3(blurDecay)) * (1.0 - txt_blur.a);
  txt_color = max(txt_color, burnInColor);
#endif

  txt_color += vec3(color);
  txt_color = applyRasterization(staticCoords, txt_color, virtualResolution, rasterizationIntensity * scanlineIntensity);

  vec3 finalColor = convertWithChroma(txt_color);
  finalColor *= mix(1.0, vBrightness, step(0.0, flickering));

#if CRT_DISPLAY_FRAME == 1
  finalColor = mix(finalColor, frameColor.rgb, frameColor.a);
#endif

  fragColor = vec4(finalColor, 1.0);
}`;
const STATIC_FRAG = `
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform float screenCurvature;
uniform float rgbShift;
uniform float frameShininess;
uniform float frameSize;
uniform float screen_brightness;
uniform float bloom;
uniform sampler2D source;
uniform sampler2D bloomSource;

float min2(vec2 v) { return min(v.x, v.y); }
float max2(vec2 v) { return max(v.x, v.y); }
float rand2(vec2 v) { return fract(sin(dot(v, vec2(12.9898, 78.233))) * 43758.5453); }
${DISTORT}

void main() {
  float shownDraw = 1.0;
  float isReflection = 0.0;
  float isScreen = 1.0;

  vec2 txt_coords = vUv;
#if CRT_CURVATURE == 1
  vec2 curvatureCoords = distortCoordinates(vUv);
  shownDraw = max2(step(vec2(0.0), curvatureCoords) - step(vec2(1.0), curvatureCoords));
  isScreen = min2(step(vec2(0.0), curvatureCoords) - step(vec2(1.0), curvatureCoords));
  isReflection = shownDraw - isScreen;
  txt_coords = curvatureCoords * (-1.0 + 2.0 * step(vec2(0.0), curvatureCoords) - 2.0 * step(vec2(1.0), curvatureCoords));
#endif

  vec3 txt_color = texture(source, txt_coords).rgb;

#if CRT_RGB_SHIFT == 1
  vec2 displacement = vec2(rgbShift, 0.0);
  vec3 rightColor = texture(source, txt_coords + displacement).rgb;
  vec3 leftColor = texture(source, txt_coords - displacement).rgb;
  txt_color.r = leftColor.r * 0.10 + rightColor.r * 0.30 + txt_color.r * 0.60;
  txt_color.g = leftColor.g * 0.20 + rightColor.g * 0.20 + txt_color.g * 0.60;
  txt_color.b = leftColor.b * 0.30 + rightColor.b * 0.10 + txt_color.b * 0.60;
#endif

  vec3 finalColor = txt_color * shownDraw;

  vec3 bloomColor = txt_color;
  float bloomAlpha = 0.0;
#if CRT_BLOOM == 1 || CRT_FRAME_SHININESS == 1
  vec4 bloomFullColor = texture(bloomSource, txt_coords);
  bloomColor = bloomFullColor.rgb;
  bloomAlpha = bloomFullColor.a;
#endif

#if CRT_BLOOM == 1
  vec3 bloomOnScreen = bloomColor * isScreen;
  finalColor += clamp(bloomOnScreen * bloom * bloomAlpha, 0.0, 0.5);
  finalColor /= 1.0 + max(bloom, 0.0);
#endif

#if CRT_FRAME_SHININESS == 1
  vec3 reflectionColor = mix(bloomColor * bloomAlpha * 2.0, finalColor, frameShininess * 0.5);
  finalColor = mix(finalColor, reflectionColor, isReflection);
#endif

  finalColor *= screen_brightness;
  float noise = rand2(vUv) - 0.5;
  finalColor = clamp(finalColor + vec3(noise * 0.025), 0.0, 1.0);
  fragColor = vec4(finalColor, 1.0);
}`;
const BURN_IN_FRAG = `
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform float burnInLastUpdate;
uniform float burnInTime;
uniform float prevLastUpdate;
uniform sampler2D txt_source;
uniform sampler2D burnInSource;

float rgb2grey(vec3 v) { return dot(v, vec3(0.21, 0.72, 0.04)); }

void main() {
  vec3 txtColor = texture(txt_source, vUv).rgb;
  vec4 accColor = texture(burnInSource, vUv);
  float prevMask = accColor.a;
  float blurDecay = clamp((burnInLastUpdate - prevLastUpdate) * burnInTime, 0.0, 1.0);
  blurDecay = max(0.0, blurDecay - prevMask);
  vec3 color = max(accColor.rgb - vec3(blurDecay), txtColor);
  float currMask = step(rgb2grey(color), rgb2grey(txtColor));
  fragColor = vec4(color, currMask);
}`;
const FRAME_FRAG = `
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform float screenCurvature;
uniform vec3 frameColor;
uniform float frameSize;
uniform float screenRadius;
uniform vec2 viewportSize;
uniform float ambientLight;
uniform float frameShininess;

float min2(vec2 v) { return min(v.x, v.y); }
float prod2(vec2 v) { return v.x * v.y; }
float rand2(vec2 v) { return fract(sin(dot(v, vec2(12.9898, 78.233))) * 43758.5453); }
${DISTORT}

float roundedRectSdfPixels(vec2 p, vec2 topLeft, vec2 bottomRight, float radiusPixels) {
  vec2 sizePixels = (bottomRight - topLeft) * viewportSize;
  vec2 centerPixels = (topLeft + bottomRight) * 0.5 * viewportSize;
  vec2 localPixels = p * viewportSize - centerPixels;
  vec2 halfSize = sizePixels * 0.5 - vec2(radiusPixels);
  vec2 d = abs(localPixels) - halfSize;
  return length(max(d, vec2(0.0))) + min(max(d.x, d.y), 0.0) - radiusPixels;
}

void main() {
  vec2 staticCoords = vUv;
  vec2 coords = distortCoordinates(staticCoords);
  float edgeSoftPixels = 1.0;
  float seamWidth = max(screenRadius, 0.5) / min2(viewportSize);

  float e = min(smoothstep(-seamWidth, seamWidth, coords.x - coords.y), smoothstep(-seamWidth, seamWidth, coords.x - (1.0 - coords.y)));
  float s = min(smoothstep(-seamWidth, seamWidth, coords.y - coords.x), smoothstep(-seamWidth, seamWidth, coords.x - (1.0 - coords.y)));
  float w = min(smoothstep(-seamWidth, seamWidth, coords.y - coords.x), smoothstep(-seamWidth, seamWidth, (1.0 - coords.x) - coords.y));
  float n = min(smoothstep(-seamWidth, seamWidth, coords.x - coords.y), smoothstep(-seamWidth, seamWidth, (1.0 - coords.x) - coords.y));

  float distPixels = roundedRectSdfPixels(coords, vec2(0.0), vec2(1.0), screenRadius);
  float frameShadow = (e * 0.66 + w * 0.66 + n * 0.33 + s);
  frameShadow *= smoothstep(0.0, edgeSoftPixels * 5.0, distPixels);

  float frameAlpha = 1.0 - frameShininess * 0.4;
  float inScreen = smoothstep(0.0, edgeSoftPixels, -distPixels);
  float alpha = mix(frameAlpha, mix(0.0, 0.3, ambientLight), inScreen);
  float glass = clamp(ambientLight * pow(max(prod2(coords * (1.0 - coords.yx)) * 25.0, 0.0), 0.5) * inScreen, 0.0, 1.0);
  vec3 frameTint = frameColor * frameShadow;
  float noise = rand2(staticCoords * viewportSize) - 0.5;
  frameTint = clamp(frameTint + vec3(noise * 0.04), 0.0, 1.0);
  fragColor = vec4(mix(frameTint, vec3(glass), inScreen), alpha);
}`;
const BLUR_FRAG = `
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D source;
uniform vec2 texelStep;
void main() {
  vec4 sum = texture(source, vUv) * 0.1996;
  sum += (texture(source, vUv + texelStep * 1.407) + texture(source, vUv - texelStep * 1.407)) * 0.2974;
  sum += (texture(source, vUv + texelStep * 3.294) + texture(source, vUv - texelStep * 3.294)) * 0.0920;
  sum += (texture(source, vUv + texelStep * 5.176) + texture(source, vUv - texelStep * 5.176)) * 0.0108;
  fragColor = sum;
}`;
(window.AtelierCrt ||= {}).shaders = { QUAD_VERT, DYNAMIC_VERT, DYNAMIC_FRAG, STATIC_FRAG, BURN_IN_FRAG, FRAME_FRAG, BLUR_FRAG };
})();
