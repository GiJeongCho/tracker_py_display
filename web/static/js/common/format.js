// 화면 표시용 서식 도우미 (여러 탭 공용).

/**
 * 걸리는 시간(초) → '45초' / '12분' / '21시간 40분' / '3시간'.
 * 1분 이상은 분 단위로 반올림한다(1300분 → '21시간 40분'). 값이 없거나 이상하면 '—'.
 * @param {number|null|undefined} sec
 */
export function formatDuration(sec) {
  const s = Number(sec);
  if (sec == null || !Number.isFinite(s) || s < 0) return '—';
  if (s < 59.5) return `${Math.round(s)}초`;
  const total = Math.round(s / 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m}분`;
  return m === 0 ? `${h}시간` : `${h}시간 ${m}분`;
}
