// The performer's sound in the house.
//
// Every element that shows the performer's video (the big screen's texture,
// the stage figure) is muted, so before this the house saw the show and heard
// nothing. This plays the performer's mic once, in one <audio> element. A
// browser that blocks autoplay gets a "Tap for sound" button.
//
// A SOMA Rooms music chain uses a second copy (testId "chain-audio") with a
// label under the stage, so both sounds play together.
import React, { useEffect, useRef, useState } from 'react';

export function PerformerAudio({ stream, testId = 'performer-audio', label, buttonTop = 16 }: { stream: MediaStream | null; testId?: string; label?: string; buttonTop?: number }): JSX.Element | null {
  const ref = useRef<HTMLAudioElement>(null);
  const [blocked, setBlocked] = useState(false);
  const mic = stream?.getAudioTracks()[0] || null;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!mic) {
      el.srcObject = null;
      setBlocked(false);
      return;
    }
    el.srcObject = new MediaStream([mic]);
    el.play().then(() => setBlocked(false)).catch(() => setBlocked(true));
  }, [mic]);

  return (
    <>
      <audio ref={ref} autoPlay data-testid={testId} />
      {label && mic && (
        <div
          data-testid={`${testId}-label`}
          style={{ position: 'fixed', bottom: 20, left: '50%', transform: 'translateX(-50%)', zIndex: 9996, padding: '6px 14px', borderRadius: 999, background: 'rgba(26,20,16,0.85)', border: '1px solid #d9b77a', color: '#fff4d2', font: '600 14px sans-serif', pointerEvents: 'none' }}
        >
          ♪ {label}
        </div>
      )}
      {blocked && (
        <button
          type="button"
          data-testid={`${testId}-unblock`}
          onClick={() => ref.current?.play().then(() => setBlocked(false)).catch(() => undefined)}
          style={{ position: 'fixed', top: buttonTop, left: '50%', transform: 'translateX(-50%)', zIndex: 9997, padding: '10px 18px', borderRadius: 999, border: '1px solid #d9b77a', background: '#1a1410', color: '#fff4d2', font: '600 15px sans-serif', cursor: 'pointer' }}
        >
          Tap for sound
        </button>
      )}
    </>
  );
}
