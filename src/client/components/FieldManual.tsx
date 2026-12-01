import { useEffect, useRef } from 'react';
import { CloseIcon } from './icons';

type FieldManualProps = {
  onClose: () => void;
};

/**
 * The Field Manual (frontend redesign): the app's real how-to-play content —
 * the ghost-hand demonstration loop (narrow = high reward + risky, wide =
 * low reward + safe) plus the three calibration rules — presented as a
 * modal from the briefing screen's secondary action. The demo values are
 * illustrative and labelled as such; nothing here touches today's challenge.
 * Escape closes; focus moves to the dialog on open (same pattern as the
 * share sheet).
 */
export const FieldManual = ({ onClose }: FieldManualProps) => {
  const sheetRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    sheetRef.current?.focus();
  }, []);

  return (
    <div className="rf-modal-wrap" role="dialog" aria-modal="true" aria-label="Field manual and calibration rules">
      <div className="rf-modal-backdrop" onClick={onClose} />
      <div className="rf-modal" ref={sheetRef} tabIndex={-1}>
        <div className="rf-modal-head">
          <span className="rf-modal-title">Field Manual</span>
          <button type="button" className="rf-modal-close" onClick={onClose} aria-label="Close">
            <CloseIcon size={18} />
          </button>
        </div>

        <div className="gt" aria-label="How to play — a short demonstration">
          <div className="gt-head">
            <span className="gt-title">Watch the vernier</span>
          </div>

          <div className="gt-stage" aria-hidden="true">
            <div className="gt-rail">
              <span className="gt-window" />
              <span className="gt-thumb gt-thumb-lo" />
              <span className="gt-thumb gt-thumb-hi" />
              <span className="gt-hand" />
            </div>
            <div className="gt-scale">
              <span>10</span>
              <span>100</span>
              <span>1K</span>
              <span>10K</span>
            </div>
            <div className="gt-caps">
              <span className="gt-cap gt-cap-a">NARROW · high reward · risky</span>
              <span className="gt-cap gt-cap-b">WIDE · low reward · safe</span>
            </div>
          </div>

          <p className="gt-line">
            Drag the two brass handles to net the answer. A <b>narrow</b> range scores high if it
            catches the truth — a <b>wide</b> range is safe but scores little, and missing the
            truth entirely scores <b>negative</b>.
          </p>
          <p className="gt-demo">DEMO · example values — nothing to do with today’s question</p>
        </div>

        <div className="gt-steps">
          <div className="gt-step">
            <i>1</i>
            <p>
              <b>Set your bounds.</b> Drag the L and R handles along the logarithmic track, tap a
              readout to type an exact value, or use the ±5% fine controls. Arrow keys fine-step;
              Shift plus an arrow jumps a tenth of a decade.
            </p>
          </div>
          <div className="gt-step">
            <i>2</i>
            <p>
              <b>Balance risk against precision.</b> A tight window collects the most points if
              the truth lands inside it; a wide window trades reward for safety. The live preview
              shows both figures — it never depends on the answer.
            </p>
          </div>
          <div className="gt-step">
            <i>3</i>
            <p>
              <b>Misses cost points.</b> If the truth falls outside your window, the score drops
              proportionally to how far beyond the nearest bound it sits — far enough and the
              score goes <b>negative</b>. There is no clipping: the instrument reports honestly.
            </p>
          </div>
        </div>

        <button
          type="button"
          className="rf-btn"
          style={{ width: '100%', marginTop: 14 }}
          onClick={onClose}
        >
          UNDERSTOOD
        </button>
      </div>
    </div>
  );
};
