type InstrumentPlateProps = {
  /** The real challenge prompt — labels the artwork accessibly. */
  prompt: string;
};

/**
 * Splash artwork (Phase E): a clean instrument graphic — a thin log-scale
 * ruler with a glowing amber bracket framing the "unknown" — replacing the
 * old globe plate. Pure inline SVG drawn from the design tokens (amber +
 * ivory), ~160px tall, no bitmaps, no external assets.
 */
export const InstrumentPlate = ({ prompt }: InstrumentPlateProps) => {
  return (
    <svg
      className="rf-plate"
      viewBox="0 0 560 190"
      role="img"
      aria-label={
        prompt
          ? `Instrument preview for: ${prompt}`
          : 'A precision log-scale ruler with a glowing bracket framing the unknown value'
      }
    >
      <defs>
        <linearGradient id="rfPlBracket" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#FFB347" />
          <stop offset="1" stopColor="#B8620B" />
        </linearGradient>
        <radialGradient id="rfPlGlow" cx="0.5" cy="0.42" r="0.55">
          <stop offset="0" stopColor="rgba(255,154,31,0.32)" />
          <stop offset="1" stopColor="rgba(255,154,31,0)" />
        </radialGradient>
      </defs>

      {/* soft amber glow behind the bracket span */}
      <ellipse cx="280" cy="74" rx="190" ry="52" fill="url(#rfPlGlow)" />

      {/* glowing bracket framing the unknown */}
      <g stroke="url(#rfPlBracket)" strokeWidth="3" fill="none" strokeLinecap="round">
        <path d="M 200 96 V 58 Q 200 52 206 52 H 354 Q 360 52 360 58 V 96" />
      </g>
      <path
        d="M 200 96 V 58 Q 200 52 206 52 H 354 Q 360 52 360 58 V 96"
        stroke="rgba(255,179,71,0.35)"
        strokeWidth="9"
        fill="none"
        strokeLinecap="round"
      />

      {/* the measured span marker */}
      <circle cx="200" cy="104" r="4" fill="#F3E9D9" />
      <circle cx="360" cy="104" r="4" fill="#F3E9D9" />
      <path d="M 204 104 H 356" stroke="rgba(243,233,217,0.4)" strokeWidth="1" strokeDasharray="2 6" fill="none" />
      <text
        x="280"
        y="38"
        textAnchor="middle"
        fontFamily="'Geist Mono', ui-monospace, 'JetBrains Mono', Menlo, monospace"
        fontSize="21"
        fontWeight="600"
        letterSpacing="2"
        fill="#FFB347"
      >
        ?
      </text>

      {/* thin log-scale ruler */}
      <rect x="48" y="126" width="464" height="10" rx="5" fill="rgba(16,12,10,0.9)" stroke="rgba(243,233,217,0.12)" />
      {/* decade anchors — majors */}
      {[48, 164, 280, 396, 512].map((x) => (
        <g key={x}>
          <path d={`M ${x} 126 V 142`} stroke="rgba(243,233,217,0.55)" strokeWidth="1.6" />
          <path d={`M ${x} 146 H ${x + 1} V 152 H ${x} Z`} fill="rgba(243,233,217,0.35)" />
        </g>
      ))}
      {/* minor rulings between anchors */}
      {Array.from({ length: 40 }, (_, i) => 48 + (i + 1) * 11.2)
        .filter((x) => [48, 164, 280, 396, 512].every((a) => Math.abs(a - x) > 1))
        .map((x) => (
          <path key={x} d={`M ${x} 128 V 134`} stroke="rgba(243,233,217,0.16)" strokeWidth="1" />
        ))}
      {/* the quiet selected window on the ruler */}
      <rect x="200" y="126" width="160" height="10" rx="5" fill="rgba(255,154,31,0.28)" stroke="rgba(255,154,31,0.45)" />
    </svg>
  );
};
