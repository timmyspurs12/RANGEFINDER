import { useState } from 'react';
import type React from 'react';
import { formatQuantity } from '../../shared/api';
import type { ChallengePublic } from '../../shared/api';
import {
  caughtScorePreview,
  formatPreviewPoints,
  missScorePreview,
  precisionBand,
  widthDecades,
} from '../../shared/preview';
import { useTweenedNumber } from '../anim';
import { InfoIcon } from './icons';
import { RangeDial } from './RangeDial';

type ChallengeCardProps = {
  challenge: ChallengePublic;
  l: number;
  u: number;
  disabled: boolean;
  onChange: (l: number, u: number) => void;
};

type Editing = 'lower' | 'upper' | null;

/** Fine-adjustment step: ±5% of the bound's physical value, in log space. */
const NUDGE_FACTOR = Math.log10(1.05);
/** Micro-vernier window shift, in decades. */
const SHIFT_STEP = 0.05;
/** Minimum window gap — the dial's one-tick rule (0.01 decades). */
const MIN_GAP = 0.01;

/**
 * The measurement screen (frontend redesign): the brass vernier apparatus
 * with live readouts, compact precision controls (±5% nudges and a micro
 * window shift), tap-to-type exact entry, and the answer-independent
 * risk/reward preview. All values come from the shared preview module, which
 * probes the SAME approved scoring formula the server scores with — no
 * answer-side information ever exists in this component.
 */
export const ChallengeCard = ({
  challenge,
  l,
  u,
  disabled,
  onChange,
}: ChallengeCardProps) => {
  const [editing, setEditing] = useState<Editing>(null);
  const [draft, setDraft] = useState('');
  const [invalid, setInvalid] = useState<string | null>(null);

  const lowerVal = Math.pow(10, l);
  const upperVal = Math.pow(10, u);
  const width = widthDecades(l, u);
  const band = precisionBand(width, challenge.domain.b - challenge.domain.a);
  const ifCaught = caughtScorePreview(l, u, challenge.domain.b - challenge.domain.a);
  const ifOutside = missScorePreview(l, u, challenge.domain.b - challenge.domain.a);
  const minV = Math.pow(10, challenge.domain.a);
  const maxV = Math.pow(10, challenge.domain.b);

  // Display tweens (Phase E): the readout numbers glide instead of jumping.
  // Purely presentational — every decision (nudge/shift/typing/submit) reads
  // the real l/u values, and screen readers get real values via labels.
  const twLower = useTweenedNumber(lowerVal);
  const twUpper = useTweenedNumber(upperVal);
  const twWidth = useTweenedNumber(width);

  const decades: number[] = [];
  for (let t = Math.ceil(challenge.domain.a); t <= Math.floor(challenge.domain.b); t++) {
    decades.push(t);
  }

  const beginEdit = (which: Exclude<Editing, null>): void => {
    setInvalid(null);
    setDraft(formatQuantity(which === 'lower' ? lowerVal : upperVal).replace(/,/g, ''));
    setEditing(which);
  };

  const commitEdit = (): void => {
    if (editing === null) return;
    const parsed = Number.parseFloat(draft.replace(/,/g, ''));
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setInvalid('Enter a number, e.g. 45,000');
      return;
    }
    const asLog = Math.log10(parsed);
    if (parsed < minV || parsed > maxV) {
      setInvalid(`Between ${formatQuantity(minV)} and ${formatQuantity(maxV)} ${challenge.unit}`);
      return;
    }
    if (editing === 'lower') {
      if (asLog >= u) {
        setInvalid('Lower bound must stay below the upper bound');
        return;
      }
      onChange(asLog, u);
    } else {
      if (asLog <= l) {
        setInvalid('Upper bound must stay above the lower bound');
        return;
      }
      onChange(l, asLog);
    }
    setInvalid(null);
    setEditing(null);
  };

  const cancelEdit = (): void => {
    setEditing(null);
    setInvalid(null);
  };

  /** Nudge one bound by ±5% (log space), clamped to the domain and the gap rule. */
  const nudge = (which: 'lower' | 'upper', dir: 1 | -1): void => {
    const raw = (which === 'lower' ? l : u) + dir * NUDGE_FACTOR;
    if (which === 'lower') {
      const clamped = Math.min(Math.max(raw, challenge.domain.a), u - MIN_GAP);
      onChange(clamped, u);
    } else {
      const clamped = Math.max(Math.min(raw, challenge.domain.b), l + MIN_GAP);
      onChange(l, clamped);
    }
  };

  /** Shift the whole window without changing its width (micro-vernier). */
  const shiftWindow = (dir: 1 | -1): void => {
    const spanW = u - l;
    const nextL = Math.min(Math.max(l + dir * SHIFT_STEP, challenge.domain.a), challenge.domain.b - spanW);
    onChange(nextL, nextL + spanW);
  };

  const shiftDisabled = disabled || l <= challenge.domain.a || u >= challenge.domain.b;

  const readout = (
    which: 'lower' | 'upper',
    label: string,
    value: number,
    tweened: number,
    editId: string
  ): React.ReactElement =>
    editing === which ? (
      <div className="rf-counter is-editing">
        <label className="rf-c-lab" htmlFor={editId}>
          {label}
        </label>
        <input
          id={editId}
          className="rf-c-input"
          inputMode="decimal"
          autoComplete="off"
          autoFocus
          value={draft}
          disabled={disabled}
          aria-describedby={invalid !== null ? 'rf-edit-err' : undefined}
          aria-invalid={invalid !== null}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitEdit();
            if (e.key === 'Escape') cancelEdit();
          }}
          onBlur={commitEdit}
        />
        <span className="rf-c-unit">{challenge.unit} · Enter saves · Esc cancels</span>
      </div>
    ) : (
      <div className="rf-counter">
        <button
          type="button"
          className="rf-counter-btn"
          onClick={() => beginEdit(which)}
          disabled={disabled}
          aria-label={`${label} ${formatQuantity(value)} ${challenge.unit}. Tap to type an exact value.`}
        >
          <span className="rf-c-lab">{label}</span>
          <span className="rf-c-val">{formatQuantity(tweened)}</span>
          <span className="rf-c-unit">{challenge.unit}</span>
        </button>
        <div className="rf-c-nudges">
          <button
            type="button"
            className="rf-nudge"
            onClick={() => nudge(which, -1)}
            disabled={disabled}
            aria-label={`${label} 5% finer`}
          >
            −5%
          </button>
          <button
            type="button"
            className="rf-nudge"
            onClick={() => nudge(which, 1)}
            disabled={disabled}
            aria-label={`${label} 5% coarser`}
          >
            +5%
          </button>
        </div>
      </div>
    );

  return (
    <div style={{ display: 'contents' }}>
      {/* Question card — the server's prompt, answer never present */}
      <section className="rf-qcard">
        <p className="rf-qcard-kick">TODAY’S QUESTION</p>
        <h2 className="rf-q">{challenge.prompt}</h2>
        <p className="rf-qcard-scale">
          Log scale {challenge.minLabel}–{challenge.maxLabel}
        </p>
      </section>

      {invalid !== null ? (
        <p id="rf-edit-err" className="rf-c-err" role="alert">
          {invalid}
        </p>
      ) : null}

      {/* MEASUREMENT PANEL — the visual centre of the screen */}
      <section className="rf-panel" aria-label="Measurement panel">
        <RangeDial
          a={challenge.domain.a}
          b={challenge.domain.b}
          l={l}
          u={u}
          disabled={disabled}
          onChange={onChange}
        />

        <div className="rf-rulerzone">
          <div className="rf-ruler" aria-hidden="true">
            {decades.map((t) => (
              <span key={t}>{formatQuantity(Math.pow(10, t))}</span>
            ))}
          </div>
        </div>

        <div className="rf-counters" aria-hidden="false">
          {readout('lower', 'Lower', lowerVal, twLower, 'rf-edit-low')}
          {readout('upper', 'Upper', upperVal, twUpper, 'rf-edit-high')}
          <div className="rf-counter is-width">
            <span className="rf-c-lab">Interval width</span>
            <span className="rf-c-val" aria-live="polite">
              {twWidth.toFixed(2)}
            </span>
            <span className="rf-c-unit">decades</span>
            <span className="rf-width-meter" aria-hidden="true">
              <i
                style={{
                  // Fill ∝ window width: the meter shrinks as the window narrows.
                  width: `${Math.min(100, Math.max(2, (twWidth / (challenge.domain.b - challenge.domain.a)) * 100)).toFixed(1)}%`,
                }}
              />
            </span>
          </div>
        </div>

        <div className="rf-prev-row">
          <span className="rf-prev-cell rf-prev-catch">
            <span className="rf-prev-lab">If caught</span>
            <span className="rf-prev-num">{formatPreviewPoints(ifCaught)}</span>
          </span>
          <span className="rf-prev-cell rf-prev-outside">
            <span className="rf-prev-lab">If just outside</span>
            <span className="rf-prev-num">{ifOutside.toFixed(1)}</span>
          </span>
          <span className="rf-prev-band">
            <span className="rf-prev-lab">Precision</span>
            <span className="rf-prev-num">{band.label}</span>
          </span>
        </div>

        <div className="rf-shift">
          <span className="rf-shift-label">Shift window</span>
          <div className="rf-shift-actions">
            <button
              type="button"
              className="rf-nudge"
              onClick={() => shiftWindow(-1)}
              disabled={shiftDisabled}
              aria-label="Shift the window left by 0.05 decades"
            >
              −0.05
            </button>
            <button
              type="button"
              className="rf-nudge"
              onClick={() => shiftWindow(1)}
              disabled={shiftDisabled}
              aria-label="Shift the window right by 0.05 decades"
            >
              +0.05
            </button>
          </div>
        </div>
      </section>

      <details className="rf-hintbox">
        <summary>
          <InfoIcon size={15} />
          How the measurement works
        </summary>
        <p className="rf-howto">
          Drag the <b>lower</b> and <b>upper</b> handles (arrow keys fine-step, Shift jumps
          further), use the <b>±5%</b> fine controls, or tap a readout to type it. Wider windows
          are safer but score less; missing the truth scores <b>negative</b>.
        </p>
      </details>
    </div>
  );
};
