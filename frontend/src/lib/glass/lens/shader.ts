/**
 * The glass lens shader. GLSL ES 1.00, so it runs on WebGL1 and WebGL2 alike.
 *
 * One fragment program renders a capsule/circle of glass over a known image
 * (the album art beneath a play button). The model, bottom to top — the same
 * order Apple's material composes in:
 *
 *  1. Shape: a rounded-box signed distance field, anti-aliased at the edge.
 *  2. Lens: a squircle height profile across a rim band; normals from the SDF
 *     gradient and the profile slope; Snell refraction per colour channel
 *     (blue bends most). The flat centre is undistorted — refraction lives in
 *     the rim, which is what separates a lens from a bulge.
 *  3. Frost: a light 7-tap disc on a mip-biased read. Apple's clear glass is
 *     barely frosted; heavy blur is the tell of web "glassmorphism".
 *  4. Tone: saturation lift, a small luminosity lift, then the dimming layer
 *     Apple puts under clear glass over media so a bold white glyph stays
 *     legible, then a light brand tint.
 *  5. Fresnel: grazing angles at the rim reflect the environment (the art's
 *     average colour) instead of transmitting.
 *  6. Specular: a tight glint and a broad sheen, plus a crisp rim line that is
 *     bright on the edge facing the light and a weaker counter-rim opposite.
 *  7. Interaction: a flat lift and a radial glow spreading from the touch point.
 *
 * `uProgress` ramps lensing and highlights together, so the glass
 * *materialises* rather than fading in.
 */

export const LENS_VERTEX = `
attribute vec2 aPos;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`

export const LENS_FRAGMENT = `
precision highp float;

uniform sampler2D uTex;
uniform vec2  uRes;
uniform vec2  uHalf;
uniform float uRadius;
uniform float uBezel;
uniform float uThickness;
uniform float uIor;
uniform float uDispersion;
uniform vec4  uUv;
uniform float uFrost;
uniform float uLodBias;
uniform vec3  uLight;
uniform vec3  uEnv;
uniform vec4  uTint;
uniform float uSaturation;
uniform float uBrightness;
uniform float uDim;
uniform float uDpr;
uniform float uProgress;
uniform vec2  uTouch;
uniform float uPress;

float sdRoundBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

// Squircle rim: (height, slope). The quartic keeps the surface flat for longer
// and turns late, so the bend reads as a lens rather than a hard ring.
vec2 squircle(float x) {
  float t = 1.0 - x;
  float t4 = t * t * t * t;
  float k = max(1.0 - t4, 1e-4);
  return vec2(pow(k, 0.25), min(t * t * t * pow(k, -0.75), 6.0));
}

vec2 refractOffset(vec3 N, float ior, float depth) {
  vec3 R = refract(vec3(0.0, 0.0, -1.0), N, 1.0 / ior);
  return R.xy / max(-R.z, 0.25) * depth;
}

vec3 frosted(vec2 uv) {
  vec2 r = uFrost * uUv.xy;
  vec3 c = texture2D(uTex, uv, uLodBias).rgb * 0.25;
  c += texture2D(uTex, uv + r * vec2( 1.000,  0.000), uLodBias).rgb * 0.125;
  c += texture2D(uTex, uv + r * vec2(-0.500,  0.866), uLodBias).rgb * 0.125;
  c += texture2D(uTex, uv + r * vec2(-0.500, -0.866), uLodBias).rgb * 0.125;
  c += texture2D(uTex, uv + r * vec2(-0.707,  0.000), uLodBias).rgb * 0.125;
  c += texture2D(uTex, uv + r * vec2( 0.354, -0.612), uLodBias).rgb * 0.125;
  c += texture2D(uTex, uv + r * vec2( 0.354,  0.612), uLodBias).rgb * 0.125;
  return c;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  vec2 lp = p - 0.5 * uRes;
  float sd = sdRoundBox(lp, uHalf, uRadius);
  float coverage = clamp(0.5 - sd, 0.0, 1.0);
  if (coverage <= 0.0) {
    gl_FragColor = vec4(0.0);
    return;
  }

  const float e = 0.5;
  vec2 g = vec2(
    sdRoundBox(lp + vec2(e, 0.0), uHalf, uRadius) - sdRoundBox(lp - vec2(e, 0.0), uHalf, uRadius),
    sdRoundBox(lp + vec2(0.0, e), uHalf, uRadius) - sdRoundBox(lp - vec2(0.0, e), uHalf, uRadius)
  );
  float gLen = length(g);
  g = gLen > 1e-5 ? g / gLen : vec2(0.0);

  float d = max(-sd, 0.0);
  float thickness = uThickness * uProgress;
  vec2 hs = squircle(clamp(d / uBezel, 0.0, 1.0));
  float z = hs.x * thickness;
  float slope = d < uBezel ? hs.y * thickness / uBezel : 0.0;
  vec3 N = normalize(vec3(g * slope, 1.0));

  // Symmetric dispersion around green: fringe without shifting the image.
  vec3 col;
  col.r = frosted((p + refractOffset(N, uIor - uDispersion, z)) * uUv.xy + uUv.zw).r;
  col.g = frosted((p + refractOffset(N, uIor,               z)) * uUv.xy + uUv.zw).g;
  col.b = frosted((p + refractOffset(N, uIor + uDispersion, z)) * uUv.xy + uUv.zw).b;

  float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = mix(vec3(luma), col, uSaturation) * uBrightness;
  col *= 1.0 - uDim;
  col = mix(col, uTint.rgb, uTint.a);

  float F0 = pow((uIor - 1.0) / (uIor + 1.0), 2.0);
  float F = F0 + (1.0 - F0) * pow(1.0 - clamp(N.z, 0.0, 1.0), 5.0);
  // Half-strength Fresnel: the rim should mostly *transmit* bent art, with
  // reflection only as a sheen on top.
  col = mix(col, uEnv, 0.55 * F * uProgress);

  vec3 H = normalize(uLight + vec3(0.0, 0.0, 1.0));
  float nh = max(dot(N, H), 0.0);
  float spec = pow(nh, 80.0) * 0.9 + pow(nh, 12.0) * 0.06 * step(0.001, slope);

  vec2 lxy = length(uLight.xy) > 1e-4 ? normalize(uLight.xy) : vec2(0.0, -1.0);
  float facing = dot(g, lxy);
  float rimBand = 1.0 - smoothstep(0.0, 1.25 * uDpr, d);
  float rim = rimBand * (0.14 + 0.55 * max(facing, 0.0) + 0.24 * max(-facing, 0.0));
  col += (spec + rim) * uProgress;

  float inner = 1.0 - smoothstep(0.0, uBezel, d);
  col *= 1.0 - inner * inner * (0.10 + 0.22 * max(-facing, 0.0)) * uProgress;

  float reach = 1.5 * 2.0 * min(uHalf.x, uHalf.y);
  float glow = uPress * (0.08 + 0.15 * (1.0 - smoothstep(0.0, reach, length(p - uTouch))));
  col += glow;

  gl_FragColor = vec4(clamp(col, 0.0, 1.0) * coverage, coverage);
}
`

/**
 * The same glass, for surfaces over live page content (bars, fields, buttons).
 *
 * WebGL cannot read the DOM behind an element, so the backdrop itself is still
 * frosted (and, on Chromium, refracted) by `backdrop-filter`. This pass paints
 * everything *else* the lens has, from the same geometry and the same light:
 * the bevelled thickness of the rim (lit on the side facing the light, shaded
 * opposite), Fresnel sheen tinted by the ambient colour, a tight specular glint,
 * the crisp rim and counter-rim, a caustic where light pools on the far inner
 * edge, a hairline of dispersion, and the touch glow. The centre is left clear.
 *
 * Output is premultiplied: a darkening layer with a light layer over it.
 * `uCenter` lets a full-bleed bar push its open edges off-canvas, so only the
 * edges that meet content get a rim.
 */
export const SURFACE_FRAGMENT = `
precision highp float;

uniform vec2  uRes;
uniform vec2  uCenter;
uniform vec2  uHalf;
uniform float uRadius;
uniform float uBezel;
uniform float uThickness;
uniform vec3  uLight;
uniform vec3  uEnv;
uniform float uStrength;
uniform float uDpr;
uniform float uProgress;
uniform vec2  uTouch;
uniform float uPress;

float sdRoundBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

vec2 squircle(float x) {
  float t = 1.0 - x;
  float t4 = t * t * t * t;
  float k = max(1.0 - t4, 1e-4);
  return vec2(pow(k, 0.25), min(t * t * t * pow(k, -0.75), 6.0));
}

float rimAt(float d, float facing, float w) {
  float band = 1.0 - smoothstep(0.0, w, d);
  return band * (0.16 + 0.62 * max(facing, 0.0) + 0.26 * max(-facing, 0.0));
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  vec2 lp = p - uCenter;
  float sd = sdRoundBox(lp, uHalf, uRadius);
  float coverage = clamp(0.5 - sd, 0.0, 1.0);
  float d = max(-sd, 0.0);
  if (coverage <= 0.0 || d > uBezel + 2.0 * uDpr && uPress <= 0.001) {
    gl_FragColor = vec4(0.0);
    return;
  }

  const float e = 0.5;
  vec2 g = vec2(
    sdRoundBox(lp + vec2(e, 0.0), uHalf, uRadius) - sdRoundBox(lp - vec2(e, 0.0), uHalf, uRadius),
    sdRoundBox(lp + vec2(0.0, e), uHalf, uRadius) - sdRoundBox(lp - vec2(0.0, e), uHalf, uRadius)
  );
  float gLen = length(g);
  g = gLen > 1e-5 ? g / gLen : vec2(0.0);

  float x = clamp(d / uBezel, 0.0, 1.0);
  float slope = d < uBezel ? squircle(x).y * uThickness / uBezel : 0.0;
  vec3 N = normalize(vec3(g * slope, 1.0));

  vec2 lxy = length(uLight.xy) > 1e-4 ? normalize(uLight.xy) : vec2(0.0, -1.0);
  float facing = dot(g, lxy);
  float tilt = 1.0 - N.z;

  // Bevel: the curved rim catches light on the lit side and falls into shade
  // opposite — this is what gives the slab its thickness.
  float bevelLit = tilt * max(facing, 0.0) * 0.55;
  float bevelShade = tilt * max(-facing, 0.0) * 0.30;

  float F = 0.04 + 0.96 * pow(tilt, 5.0);
  vec3 H = normalize(uLight + vec3(0.0, 0.0, 1.0));
  float nh = max(dot(N, H), 0.0);
  float spec = (pow(nh, 90.0) * 0.85 + pow(nh, 14.0) * 0.07) * step(0.001, slope);

  // Light entering on the lit side exits and pools on the far inner edge.
  float caustic = (1.0 - smoothstep(0.0, uBezel * 0.9, d)) * smoothstep(0.0, 0.25, x)
                  * max(-facing, 0.0) * 0.10;

  // A hairline of dispersion: each channel's rim sits a fraction of a pixel
  // apart. Kept to a fifth of a pixel — any wider and the whole edge turns
  // into a coloured outline instead of a white rim with a faint fringe.
  float w = 1.2 * uDpr;
  float sp = 0.2 * uDpr;
  vec3 rim = vec3(
    rimAt(d + sp, facing, w),
    rimAt(d, facing, w),
    rimAt(max(d - sp, 0.0), facing, w)
  );

  // The wash tints the reflection but does not own it: a fully coloured
  // Fresnel ring reads as a drawn outline, not as light on an edge.
  vec3 light = vec3(bevelLit + spec + caustic) + rim + mix(vec3(1.0), uEnv, 0.25) * F * 0.28;
  float reach = 1.4 * min(uHalf.x, uHalf.y) + 24.0 * uDpr;
  float glow = uPress * (0.05 + 0.13 * (1.0 - smoothstep(0.0, reach, length(p - uTouch))));
  light += glow;
  light *= uStrength * uProgress;

  float la = clamp(max(max(light.r, light.g), light.b), 0.0, 1.0);
  float shade = clamp(bevelShade * uStrength * uProgress, 0.0, 1.0);
  vec3 col = clamp(light, 0.0, 1.0);
  float a = la + shade * (1.0 - la);
  gl_FragColor = vec4(col, a) * coverage;
}
`
