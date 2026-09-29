/**
 * Cymatics — Chladni plate.
 *
 * The physically honest choice: this is literally what sound does to matter.
 * A vibrating plate driven at a resonant frequency develops standing waves, and
 * loose particles on its surface migrate away from the antinodes and collect
 * along the nodal lines where the plate is still. Bow a steel plate with sand
 * on it and you get exactly this.
 *
 * The field is the classic square-plate solution
 *
 *     f(x,y) = cos(nπx)cos(mπy) − cos(mπx)cos(nπy)
 *
 * with the nodal set at f = 0. Particles do gradient descent on |f| under
 * damping, with a thermal random walk whose temperature is the track's energy —
 * so loud passages keep the sand agitated and quiet ones let it settle into
 * crisp lines. The mode numbers n and m are driven by spectral content and are
 * left fractional, which makes the pattern morph continuously between modes
 * instead of snapping between integer states.
 *
 * The anticipation trick: the pull toward the nodes ramps up across beatPhase
 * so the sand visibly tightens just before the beat lands, and the onset
 * impulse then scatters it. Reacting to the onset alone always reads a frame
 * late; winding up beforehand is what makes it feel locked to the music.
 */

import { approach, clamp, clamp01 } from '@/lib/audio/dsp'
import type { AudioFrame } from '@/lib/audio/types'
import { GLSL_NOISE } from '../gl/core'
import { ParticleSystem, POINT_SPRITE_FS } from '../gl/particles'
import type { Palette, Scene, SceneContext, SceneFactory } from '../types'

const CHLADNI_GLSL = `
const float PI = 3.14159265359;

float chladniMode(vec2 p, vec2 nm) {
  float a = cos(nm.x * PI * p.x) * cos(nm.y * PI * p.y);
  float b = cos(nm.y * PI * p.x) * cos(nm.x * PI * p.y);
  return a - b;
}

// Superposition of two modes. A real plate driven by two frequencies at once
// develops both patterns simultaneously and they interfere — which is exactly
// what a chord is. Driving the second mode from polyphony means a held chord
// produces visibly richer nodal geometry than a single line, for free and for
// the right reason.
float chladni(vec2 p, vec2 nm, vec2 nm2, float blend) {
  float primary = chladniMode(p, nm);
  if (blend < 0.001) return primary;
  return (primary + chladniMode(p, nm2) * blend) / (1.0 + blend);
}
`

const UPDATE_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec2 a_vel;
layout(location = 2) in float a_seed;
layout(location = 3) in float a_life;

out vec2 v_pos;
out vec2 v_vel;
out float v_seed;
out float v_life;

uniform float u_dt;
uniform float u_time;
uniform vec2 u_nm;
uniform vec2 u_nm2;
uniform float u_blend;
uniform float u_pull;
uniform float u_temp;
uniform float u_damp;
uniform float u_onset;
uniform float u_swirl;
uniform float u_respawn;

${GLSL_NOISE}
${CHLADNI_GLSL}

void main() {
  vec2 p = a_pos;
  vec2 v = a_vel;

  // Gradient descent on |f|: the nodal lines are the minima, so this is the
  // force that gathers sand into the pattern.
  const float e = 0.0055;
  float gx = abs(chladni(p + vec2(e, 0.0), u_nm, u_nm2, u_blend))
           - abs(chladni(p - vec2(e, 0.0), u_nm, u_nm2, u_blend));
  float gy = abs(chladni(p + vec2(0.0, e), u_nm, u_nm2, u_blend))
           - abs(chladni(p - vec2(0.0, e), u_nm, u_nm2, u_blend));
  vec2 grad = vec2(gx, gy) / (2.0 * e);

  v -= grad * u_pull * u_dt;

  // Thermal agitation. Without this the sand freezes solid the moment it finds
  // a node and the whole plate stops moving between beats.
  vec2 jitter = hash22(vec2(a_seed * 311.7, u_time * 61.3 + a_seed)) - 0.5;
  v += jitter * u_temp * u_dt;

  // Kick impulse, radially outward, scattering the settled pattern.
  float r = max(length(p), 1e-4);
  vec2 radial = p / r;
  v += radial * u_onset * u_dt * 14.0;

  // Vocal chops twist instead of scattering. Giving the two events orthogonal
  // motions is what lets you *see* which one fired: drums throw the sand out,
  // chops spin it around the plate. Scaled by radius so the centre does not
  // whip, and signed so consecutive chops alternate direction.
  v += vec2(-radial.y, radial.x) * u_swirl * r * u_dt * 9.0;

  // Semi-implicit Euler with exponential damping — frame-rate independent and
  // unconditionally dissipative, so the system cannot gain energy over a long
  // session no matter how hard it is driven.
  v *= exp(-u_damp * u_dt);
  p += v * u_dt;

  // Reflect at the plate edge; the plate is clamped, so energy bounces back in.
  if (p.x < -1.0) { p.x = -2.0 - p.x; v.x = -v.x * 0.5; }
  if (p.x >  1.0) { p.x =  2.0 - p.x; v.x = -v.x * 0.5; }
  if (p.y < -1.0) { p.y = -2.0 - p.y; v.y = -v.y * 0.5; }
  if (p.y >  1.0) { p.y =  2.0 - p.y; v.y = -v.y * 0.5; }
  p = clamp(p, vec2(-1.0), vec2(1.0));

  // Slow recycling keeps the field from permanently depleting the antinodes,
  // which would leave large dead regions after a few minutes.
  float life = a_life - u_dt * u_respawn;
  if (life <= 0.0) {
    vec2 fresh = hash22(vec2(a_seed * 7.13, u_time * 3.1)) * 2.0 - 1.0;
    p = fresh;
    v = vec2(0.0);
    life = 1.0 + hash11(a_seed + u_time) * 1.5;
  }

  v_pos = p;
  v_vel = v;
  v_seed = a_seed;
  v_life = life;
}
`

const RENDER_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec2 a_vel;
layout(location = 2) in float a_seed;
layout(location = 3) in float a_life;

out vec3 v_color;
out float v_alpha;

uniform vec2 u_nm;
uniform vec2 u_nm2;
uniform float u_blend;
uniform vec2 u_scale;
uniform vec3 u_primary;
uniform vec3 u_secondary;
uniform vec3 u_accent;
uniform float u_size;
uniform float u_energy;
uniform float u_centroid;
uniform float u_vocal;
uniform float u_pitchClass;
uniform float u_pitchConf;
uniform float u_flash;

${CHLADNI_GLSL}

void main() {
  gl_Position = vec4(a_pos * u_scale, 0.0, 1.0);

  float speed = length(a_vel);
  // How close this grain is to a nodal line, 1 = settled on the line.
  float settled = 1.0 - clamp(abs(chladni(a_pos, u_nm, u_nm2, u_blend)) * 1.3, 0.0, 1.0);

  // Settled grains are small, hot and bright; drifting ones are larger, dimmer
  // and cooler. That contrast is what makes the nodal lines legible.
  gl_PointSize = u_size * (0.75 + speed * 5.0) * (1.0 - settled * 0.35);

  vec3 cool = mix(u_secondary, u_primary, clamp(u_centroid * 1.4, 0.0, 1.0));
  vec3 hot = mix(u_primary, u_accent, clamp(settled * 1.2, 0.0, 1.0));
  // Vocals push the whole plate toward the accent, so a chop lands as a colour
  // change as well as a motion — the two together read as one gesture.
  vec3 tone = mix(mix(cool, hot, settled), u_accent, clamp(u_vocal * 0.75, 0.0, 0.7));

  // Note colour: the pitch class picks a point on a loop through the album
  // palette, so a melody moves the plate's hue and a repeated note returns to
  // the same colour. Applied only in proportion to pitch confidence, so
  // unpitched material keeps the plain palette rather than flickering.
  float t = fract(u_pitchClass) * 3.0;
  vec3 pitchTone =
      t < 1.0 ? mix(u_primary, u_secondary, t)
    : t < 2.0 ? mix(u_secondary, u_accent, t - 1.0)
              : mix(u_accent, u_primary, t - 2.0);
  tone = mix(tone, pitchTone, clamp(u_pitchConf * 0.7, 0.0, 0.6));

  v_color = tone * (0.55 + u_energy * 0.9) * u_flash;

  float fade = clamp(a_life, 0.0, 1.0);
  v_alpha = (0.10 + settled * 0.55 + clamp(speed * 1.6, 0.0, 0.30)) * fade;
}
`

const FIXED_STEP = 1 / 120
const MAX_STEPS = 3

class ChladniScene implements Scene {
  readonly id = 'chladni'

  private gl: WebGL2RenderingContext
  private particles: ParticleSystem
  private context: SceneContext
  private accumulator = 0
  private time = 0
  private width: number
  private height: number

  private modeN = 3
  private modeM = 4
  private swirl = 0
  private swirlSign = 1
  private blend = 0

  constructor(context: SceneContext) {
    this.context = context
    this.gl = context.gl
    this.width = context.width
    this.height = context.height

    const count = Math.max(
      6000,
      Math.round(140000 * context.quality.density * (context.surface === 'panel' ? 0.35 : 1)),
    )

    this.particles = new ParticleSystem(this.gl, {
      count,
      attributes: [{ size: 2 }, { size: 2 }, { size: 1 }, { size: 1 }],
      varyings: ['v_pos', 'v_vel', 'v_seed', 'v_life'],
      updateVertexShader: UPDATE_VS,
      renderVertexShader: RENDER_VS,
      renderFragmentShader: POINT_SPRITE_FS,
      seed: (data, offset, index, total) => {
        // Golden-angle spiral rather than uniform random: it starts visually
        // organised, so the first second of the scene is a pattern collapsing
        // into shape instead of noise resolving out of static.
        const t = index / total
        const angle = index * 2.39996323
        const radius = Math.sqrt(t) * 0.98
        data[offset] = Math.cos(angle) * radius
        data[offset + 1] = Math.sin(angle) * radius
        data[offset + 2] = 0
        data[offset + 3] = 0
        data[offset + 4] = t * 997.3 + 0.113
        data[offset + 5] = 0.5 + t * 2
      },
    })
  }

  resize(width: number, height: number): void {
    this.width = width
    this.height = height
  }

  setQuality(quality: SceneContext['quality']): void {
    this.context = { ...this.context, quality }
  }

  update(frame: AudioFrame, palette: Palette): void {
    const gl = this.gl
    const { reducedMotion } = this.context
    const calm = reducedMotion ? 0.42 : 1

    // --- Drive the mode numbers ------------------------------------------
    // Brightness picks the horizontal mode, midrange the vertical, so a track's
    // timbre chooses the pattern's geometry rather than just its intensity.
    // --- Mode numbers -----------------------------------------------------
    // A real Chladni plate's mode numbers are set by the frequency driving it:
    // higher note, finer pattern. So when a pitch is actually detectable, it
    // drives the modes directly and the plate follows the melody. Timbre
    // (centroid, band balance) only takes over when nothing pitched is playing,
    // which keeps drum-only passages from freezing the geometry.
    const pitched = clamp01(frame.pitchConfidence * 1.6)
    const fromPitch = 1.8 + frame.pitch * 9.5
    const fromTimbre = 1.6 + frame.centroid * 7.5 + frame.groups.bass * 2.4
    const targetN =
      fromTimbre + (fromPitch - fromTimbre) * pitched + frame.impact * 3.0
    // The second mode number tracks a musical interval above the first rather
    // than an unrelated value, so the two superposed patterns stay harmonically
    // related and the interference reads as structure instead of noise.
    const targetM =
      1.6 +
      frame.groups.mid * 5.5 +
      frame.groups.presence * 4.2 +
      frame.hat * 2.5 +
      frame.lead * 1.5

    // Morph fast on a drop or a new note, slowly otherwise: the pattern
    // reconfiguring is the scene's biggest gesture and should stay a big moment.
    const morphTau = reducedMotion
      ? 3.2
      : Math.max(0.16, 1.15 - frame.impact * 0.85 - frame.lead * 0.35)
    // Clamped to a legible band. Past roughly mode 11 the nodal cells fall
    // below a few pixels and the whole plate degenerates into uniform speckle —
    // the structure is still mathematically there, but you cannot see it.
    this.modeN = clamp(approach(this.modeN, targetN, frame.dt, morphTau), 1.5, 10)
    this.modeM = clamp(approach(this.modeM, targetM, frame.dt, morphTau), 1.5, 10)

    // Polyphony superposes a second mode a fifth above the first (ratio 3:2) —
    // a held chord therefore builds visibly richer nodal geometry than a single
    // line, and a monophonic lead leaves it clean.
    this.blend = approach(
      this.blend,
      clamp01(frame.keys * 1.2 + frame.harmonicity * 0.3) * 0.42,
      frame.dt,
      0.5,
    )

    // Sidechain the gathering force: the sand slams onto the nodal lines between
    // kicks and is thrown loose as each one lands.
    // Sustained material lets the plate settle: a held pad or chord raises the
    // gathering force and calms the agitation, so the sand resolves into crisp
    // nodal lines during the quiet passages instead of staying permanently
    // fizzing. Percussive material does the opposite. This is what gives the
    // scene dynamics across a whole track rather than one constant texture.
    const settle = clamp01(frame.sustain * 0.7 + frame.keys * 0.5)
    const pull = 2.8 * (0.45 + frame.pump * 1.15) * (0.6 + frame.energy * 0.9) * (1 + settle * 0.7)
    const temperature =
      (0.5 +
        frame.rms * 4.5 +
        frame.kick * 14 +
        frame.hat * 5 +
        frame.impact * 8 +
        frame.lead * 3) *
      (1 - settle * 0.45) *
      calm
    const onset = (frame.kick * frame.kick * 0.75 + frame.impact * 0.3) * calm

    // Flip the twist direction on each new chop so a repeated vocal stab reads
    // as call-and-response rather than as one continuous spin.
    if (frame.isChop) this.swirlSign = -this.swirlSign
    const swirlTarget = (frame.chop * frame.chop * 1.5 + frame.vocal * 0.45) * this.swirlSign
    this.swirl = approach(this.swirl, swirlTarget * calm, frame.dt, 0.09)

    // --- Fixed-timestep integration --------------------------------------
    this.accumulator += frame.dt
    // Clamp so returning from a background tab cannot run hundreds of steps.
    if (this.accumulator > FIXED_STEP * MAX_STEPS) this.accumulator = FIXED_STEP * MAX_STEPS

    const update = this.particles.updateProgram
    update.use()
    gl.uniform2f(update.loc('u_nm'), this.modeN, this.modeM)
    // A perfect fifth above (3:2), so the superposed pattern stays consonant.
    gl.uniform2f(update.loc('u_nm2'), this.modeN * 1.5, this.modeM * 1.5)
    gl.uniform1f(update.loc('u_blend'), this.blend)
    gl.uniform1f(update.loc('u_pull'), pull)
    gl.uniform1f(update.loc('u_temp'), temperature)
    gl.uniform1f(update.loc('u_damp'), 3.1)
    gl.uniform1f(update.loc('u_onset'), onset)
    gl.uniform1f(update.loc('u_swirl'), this.swirl)
    gl.uniform1f(update.loc('u_respawn'), 0.055)
    gl.uniform1f(update.loc('u_dt'), FIXED_STEP)

    while (this.accumulator >= FIXED_STEP) {
      this.accumulator -= FIXED_STEP
      this.time += FIXED_STEP
      gl.uniform1f(update.loc('u_time'), this.time)
      this.particles.step()
    }

    // --- Draw -------------------------------------------------------------
    // Keep the plate square: a stretched Chladni figure stops looking like a
    // physical plate and starts looking like a screensaver.
    const scaleX = Math.min(1, this.height / Math.max(1, this.width))
    const scaleY = Math.min(1, this.width / Math.max(1, this.height))
    const shortSide = Math.min(this.width, this.height)

    const render = this.particles.renderProgram
    render.use()
    gl.uniform2f(render.loc('u_nm'), this.modeN, this.modeM)
    gl.uniform2f(render.loc('u_nm2'), this.modeN * 1.5, this.modeM * 1.5)
    gl.uniform1f(render.loc('u_blend'), this.blend)
    gl.uniform1f(render.loc('u_pitchClass'), frame.pitchClass)
    gl.uniform1f(render.loc('u_pitchConf'), frame.pitchConfidence)
    // Leads and chops flash the plate; drums do not, so the two stay distinct.
    gl.uniform1f(render.loc('u_flash'), 1 + frame.lead * 0.5 + frame.chop * 0.6)
    gl.uniform2f(render.loc('u_scale'), scaleX * 0.96, scaleY * 0.96)
    gl.uniform3fv(render.loc('u_primary'), palette.primary as unknown as Float32List)
    gl.uniform3fv(render.loc('u_secondary'), palette.secondary as unknown as Float32List)
    gl.uniform3fv(render.loc('u_accent'), palette.accent as unknown as Float32List)
    gl.uniform1f(render.loc('u_size'), clamp(shortSide / 620, 0.9, 3.2))
    gl.uniform1f(
      render.loc('u_energy'),
      clamp01(frame.energy + frame.kick * 0.8 + frame.impact * 0.5),
    )
    gl.uniform1f(render.loc('u_centroid'), frame.centroid)
    gl.uniform1f(render.loc('u_vocal'), clamp01(frame.vocal + frame.chop * 0.6))

    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE)
    this.particles.draw()
    gl.disable(gl.BLEND)
  }

  dispose(): void {
    this.particles.dispose()
  }
}

export const createChladniScene: SceneFactory = (context) => new ChladniScene(context)
