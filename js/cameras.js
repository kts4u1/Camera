/**
 * 카메라(렌즈) 고르기와 음성 안내 문구. 브라우저 없이 테스트할 수 있는 순수 함수만 둡니다.
 *
 * 전면 카메라는 대부분 화각이 좁아서(가로 약 70~75°) 사람들이 가까이 붙어 앉으면 폰을 테이블에서 한참 떨어뜨려야
 * 모두가 들어옵니다. 후면 초광각(0.5×) 렌즈는 가로 약 100~110°라 같은 거리에서 거의 두 배 넓게 보여서,
 * 폰을 테이블 끝에 바로 둬도 됩니다.
 *
 * 웹에서는 렌즈 종류를 알려주는 표준 값이 없어서 카메라 이름(label)으로 짐작합니다.
 *  - 아이폰 Safari: "Back Ultra Wide Camera" / "후면 울트라 와이드 카메라"처럼 렌즈마다 따로 나옵니다(언어에 따라 이름이 다름).
 *  - 안드로이드 Chrome: "camera2 0, facing back"처럼 번호만 나와서 어느 게 초광각인지 알 수 없습니다.
 *    그래서 화면에서 렌즈를 하나씩 골라 보며 가장 넓게 보이는 걸 쓰게 합니다.
 */

const ULTRA = /ultra\s*-?\s*wide|울트라\s*와이드|초광각|0[.,]5\s*[x×]/i;
const TELE = /tele|망원/i;
const VIRTUAL_WIDE = /dual\s*wide|triple|듀얼\s*와이드|트리플/i;
const FRONT = /\bfront\b|전면|\bselfie\b|facetime|셀피/i;
const BACK = /\bback\b|\brear\b|후면/i;

/** @param {string} label @returns {{ facing: 'user'|'environment'|null, kind: 'ultra'|'tele'|'virtual'|'normal' }} */
export function lensInfo(label = '') {
  const l = String(label);
  const facing = FRONT.test(l) ? 'user' : BACK.test(l) ? 'environment' : null;
  const kind = ULTRA.test(l) ? 'ultra' : TELE.test(l) ? 'tele' : VIRTUAL_WIDE.test(l) ? 'virtual' : 'normal';
  return { facing, kind };
}

/**
 * 이름만 보고 확실히 '가장 넓은' 렌즈(초광각)를 고를 수 있으면 그 카메라, 아니면 null.
 * @param {{ deviceId: string, label: string, kind?: string }[]} devices enumerateDevices 결과
 * @param {'user'|'environment'} facing
 */
export function pickWidest(devices, facing) {
  const cams = devices.filter((d) => (d.kind ?? 'videoinput') === 'videoinput' && d.deviceId);
  const ultra = cams.filter((d) => {
    const info = lensInfo(d.label);
    return info.kind === 'ultra' && (info.facing ?? 'environment') === facing;
  });
  return ultra[0] ?? null;
}

/**
 * 렌즈 고르기 목록에 보여줄 이름.
 * @param {{ label: string }} device
 * @param {number} index 목록 순서 (이름이 없을 때 번호로 씀)
 */
export function lensName(device, index) {
  const label = String(device?.label ?? '').trim();
  const { facing, kind } = lensInfo(label);
  let name = label;
  const android = /^camera2?\s*(\d+)\s*,\s*facing\s*(front|back)/i.exec(label);
  if (android) name = `${android[2].toLowerCase() === 'front' ? '전면' : '후면'} 카메라 ${android[1]}`;
  if (!name) name = `카메라 ${index + 1}`;
  // 전면 초광각(아이폰 17 등)은 화면이 사람들 쪽을 향한 채 넓게 볼 수 있어서 추천,
  // 후면 초광각은 가장 넓지만 화면이 반대쪽을 봄
  if (kind === 'ultra') name = `🔭 ${name} (${facing === 'user' ? '추천' : '가장 넓게'})`;
  else if (kind === 'tele') name += ' (좁게)';
  else if (facing === 'user' && !/전면|front/i.test(name)) name = `전면 · ${name}`;
  return name;
}

/**
 * 렌즈 목록 순서: 전면 초광각(추천) → 후면 초광각 → 나머지(원래 순서).
 * @template {{ label: string }} T
 * @param {T[]} devices
 * @returns {T[]}
 */
export function orderLenses(devices) {
  const rank = (d) => {
    const { facing, kind } = lensInfo(d.label);
    if (kind !== 'ultra') return 2;
    return facing === 'user' ? 0 : 1;
  };
  return devices.map((d, i) => ({ d, i, r: rank(d) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.d);
}

/**
 * 가장 넓게 보려면 맞출 줌. 지금보다 넓게 할 수 없거나 줌을 지원하지 않으면 null (그대로 둠).
 *  - 1보다 작은 줌(0.5× 등)을 쓸 수 있는 카메라
 *  - 아이폰 '듀얼 와이드'처럼 렌즈 여러 개를 묶은 카메라가 넓은 렌즈보다 당겨진 줌으로 시작한 경우
 * @param {{ zoom?: { min?: number, max?: number } } | null | undefined} caps track.getCapabilities()
 * @param {number | undefined} [current] track.getSettings().zoom
 */
export function widestZoom(caps, current) {
  const z = caps?.zoom;
  if (!z || typeof z.min !== 'number' || !(z.min > 0)) return null;
  if (z.min < 1) return current != null && current <= z.min + 1e-6 ? null : z.min;
  if (typeof current === 'number' && current > z.min + 1e-6) return z.min;
  return null;
}

/** 저장해 둔 렌즈 { id, label } (예전 형식인 deviceId 문자열도 읽음) */
export function savedLens(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') return { id: entry, label: '' };
  if (typeof entry.id !== 'string' || !entry.id) return null;
  return { id: entry.id, label: String(entry.label ?? '') };
}

const UNITS = ['', '한', '두', '세', '네', '다섯', '여섯', '일곱', '여덟', '아홉'];
const TENS = ['', '열', '스물', '서른', '마흔', '쉰', '예순', '일흔', '여든', '아흔'];

/** 잔을 세는 우리말 수: 1 → 한, 3 → 세, 20 → 스무, 21 → 스물한. 100 이상은 숫자 그대로. */
export function koCount(n) {
  const v = Math.floor(Number(n));
  if (!(v > 0) || v >= 100) return String(n);
  if (v === 20) return '스무';
  return TENS[Math.floor(v / 10)] + UNITS[v % 10];
}

/**
 * 카운트했을 때 소리 내어 읽을 문구. 예: "민수, 소주 세 잔째"
 * @param {string} name 자리 이름
 * @param {string} drinkLabel '소주' | '맥주'
 * @param {number} n 그 술 몇 잔째인지
 */
export function countPhrase(name, drinkLabel, n) {
  return `${name}, ${drinkLabel} ${koCount(n)} 잔째`;
}
