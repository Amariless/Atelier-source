// Perfiles de fábrica de cool-retro-term.
//
// Copyright (c) 2013-2021 Filippo Scognamiglio — https://github.com/Swordfish90/cool-retro-term
// Valores de ApplicationSettings.qml y de app/qml/config/versions.js (themes.json es una copia de sus 20 temas),
// reescrito en TypeScript para Sonora y luego para Atelier (diciembre de 2026).
// Licencia GPL-3.0-or-later; sin ninguna garantía. Texto completo en el archivo LICENSE.
// Solo lo que se calcula a partir de un perfil (ApplicationSettings.qml, ShaderTerminal.qml, TerminalFrame.qml).
(() => {
const lint = (a, b, t) => (1 - t) * a + t * b;
const mix = (a, b, t) => [lint(a[0], b[0], t), lint(a[1], b[1], t), lint(a[2], b[2], t)];
const rgb = (hex) => [0, 2, 4].map((i) => parseInt(hex.substring(i + 1, i + 3), 16) / 256);
function deriveProfile(p) {
  const saturated = mix(rgb(p.fontColor), [1, 1, 1], p.saturationColor * 0.5);
  const fontColor = mix(rgb(p.backgroundColor), saturated, 0.7 + p.contrast * 0.3);
  const backgroundColor = mix(saturated, rgb(p.backgroundColor), 0.7 + p.contrast * 0.3);
  const staticFrame = rgb(p.frameColor).map((c) => Math.min(1, c + 0.1));
  const light = mix(fontColor, backgroundColor, 0.2).map((c) => c * 0.2);
  const screenRadius = lint(4, 120, p.screenRadius);
  return {
    fontColor,
    backgroundColor,
    frameColor: mix(light, staticFrame, 0.125 + 0.75 * p.ambientLight),
    screenRadius,
    margin: lint(1, 40, p.margin) + (1 - Math.SQRT1_2) * screenRadius,
    frameShininess: p.frameShininess * 0.5,
    // Una duración puesta en el perfil (versión 2) manda sobre la que sale de `burnIn`.
    burnInTime: 1 / (p.fadeDuration > 0 ? p.fadeDuration : lint(0.16, 1.6, p.burnIn)),
    bloom: p.bloom * 2.5,
    brightness: lint(0.5, 1.5, p.brightness),
    glowingLine: p.glowingLine * 0.2,
    horizontalSyncStrength: lint(0.05, 0.35, p.horizontalSync),
    frameEnabled: p.ambientLight > 0 || p.frameSize > 0 || p.screenCurvature > 0
  };
}
function deriveGeometry(p, width, height) {
  const scale = 1024 / (0.5 * width + 0.5 * height);
  return { screenCurvature: p.screenCurvature * 0.6 * scale, frameSize: p.frameSize * 0.05 * scale };
}
Object.assign((window.AtelierCrt ||= {}), { deriveProfile, deriveGeometry });
})();
