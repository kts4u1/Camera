"""자동 테스트용 가짜 술자리 영상을 만듭니다.

세 사람(같은 인물 사진을 크기·위치만 다르게 배치)이 앉아 있고, 각자 앞 테이블에 잔이 놓여 있습니다.
  - 3.5~6.8초: 3번(오른쪽) 사람이 큰 맥주잔을 어깨 높이로 들어 보여줌  → 3번 맥주 +1 기대
  - 8.0~11.6초: 1번(왼쪽) 사람이 작은 소주잔을 들어 보여줌             → 1번 소주 +1 기대
  - 2번(가운데 뒤쪽)은 잔을 들지 않음                                  → 0 기대
잔은 같은 커피잔 사진을 크기·비율만 바꿔 씁니다. 소주잔은 작게, 맥주잔은 크고 조금 길쭉하게.

사용법:
  python3 tests/e2e/make_scene.py --face astronaut.png --cup coffee.png --out tests/e2e/fixtures
  (이미지는 scikit-image 의 공개 샘플 데이터 skimage/data/astronaut.png, coffee.png 를 사용했습니다.
   pip download scikit-image --no-deps 로 받은 .whl 을 unzip 하면 들어 있습니다.)

결과: scene.webm (영상 파일 모드용), scene.y4m (가짜 카메라용), scene.json (정답 위치),
      scene_back.webm (카메라를 등지고 앉은 사람 장면, 아래 build_back 참고),
      scene_pan.webm (도중에 폰이 밀리는 장면, 아래 build_pan 참고)
"""

import argparse
import json
import os
import shutil
import subprocess
import tempfile

from PIL import Image, ImageDraw, ImageFilter

W, H = 1280, 720
FPS = 15
DURATION = 12.0

# 인물 사진(astronaut.png 512×512)에서 머리~어깨 부분과 그 안의 얼굴 중심/너비
PERSON_CROP = (40, 0, 400, 430)
FACE_IN_CROP = (225 - 40, 122)  # 얼굴 중심 (crop 좌표)
FACE_W_IN_CROP = 112

# coffee.png(600×400)에서 잔 부분
CUP_CROP = (160, 10, 425, 320)

PEOPLE = [
    # (얼굴 중심 x, 얼굴 중심 y, 배율, 마시는 술)
    (250, 250, 0.85, "soju"),
    (650, 205, 0.6, "soju"),
    (1040, 250, 0.85, "beer"),
]
# 술 종류별 잔 모양: (잔 높이 ÷ 얼굴 너비, 세로÷가로 비율)
# AI 얼굴 박스 높이는 이 사진에서 얼굴 너비의 약 0.78배라, 얼굴 박스 대비로는 소주잔 ≈ 0.55, 맥주잔 ≈ 1.25.
GLASSES = {
    "soju": (0.43, 1.0),
    "beer": (0.98, 1.35),
}
TABLE_Y = 470
EVENTS = [
    # (사람 번호, 시작초, 끝초). 테스트 서버(GPU 없음)는 분석이 1초에 1~2번뿐이라 3초 넘게 들고 있게 함
    (2, 3.5, 6.8),
    (0, 8.0, 11.6),
]


def build(face_path, cup_path, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    person_src = Image.open(face_path).convert("RGB").crop(PERSON_CROP)
    cup_src = Image.open(cup_path).convert("RGB").crop(CUP_CROP)

    # 배경: 어두운 벽 + 나무 테이블
    bg = Image.new("RGB", (W, H), (46, 38, 34))
    d = ImageDraw.Draw(bg)
    for i in range(0, W, 160):
        d.rectangle([i, 0, i + 80, TABLE_Y], fill=(52, 43, 38))

    people = []
    for idx, (fx, fy, s, drink) in enumerate(PEOPLE):
        pw, ph = int(person_src.width * s), int(person_src.height * s)
        img = person_src.resize((pw, ph), Image.LANCZOS)
        # 사진 테두리가 너무 도드라지지 않게 가장자리를 부드럽게
        mask = Image.new("L", (pw, ph), 0)
        ImageDraw.Draw(mask).rounded_rectangle([6, 6, pw - 6, ph - 6], radius=int(40 * s), fill=255)
        mask = mask.filter(ImageFilter.GaussianBlur(6))
        x0 = int(fx - FACE_IN_CROP[0] * s)
        y0 = int(fy - FACE_IN_CROP[1] * s)
        face_w = FACE_W_IN_CROP * s
        people.append({"img": img, "mask": mask, "pos": (x0, y0), "face": (fx, fy), "faceW": face_w, "scale": s, "drink": drink})
        bg.paste(img, (x0, y0), mask)

    # 테이블(사람의 아랫부분을 가림)
    d = ImageDraw.Draw(bg)
    d.rectangle([0, TABLE_Y, W, H], fill=(112, 70, 40))
    for i in range(0, H - TABLE_Y, 18):
        d.line([0, TABLE_Y + i, W, TABLE_Y + i + 6], fill=(100, 62, 35), width=2)

    def cup_img(drink, face_w):
        rel_h, aspect = GLASSES[drink]
        ch = int(face_w * rel_h)
        cw = int(ch / aspect)
        return cup_src.resize((cw, ch), Image.LANCZOS)

    def cup_positions(t):
        out = []
        for idx, p in enumerate(people):
            fx, fy = p["face"]
            s = p["scale"]
            cup = cup_img(p["drink"], p["faceW"])
            table_pos = (int(fx - cup.width / 2), int(TABLE_Y + 25 * s))
            # 잔의 중심이 얼굴 중심에서 오른쪽 1.25, 아래 1.15 얼굴너비쯤(가슴~어깨 높이)에 오도록
            raised_pos = (int(fx + p["faceW"] * 1.25 - cup.width / 2), int(fy + p["faceW"] * 1.15 - cup.height / 2))
            pos = table_pos
            for who, t0, t1 in EVENTS:
                if who == idx and t0 <= t < t1:
                    pos = raised_pos
            out.append((cup, pos))
        return out

    tmp = tempfile.mkdtemp()
    n = int(DURATION * FPS)
    for i in range(n):
        t = i / FPS
        frame = bg.copy()
        for cup, pos in cup_positions(t):
            frame.paste(cup, pos)
        frame.save(os.path.join(tmp, f"f{i:04d}.png"))

    frames = os.path.join(tmp, "f%04d.png")
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(FPS), "-i", frames,
         "-c:v", "libvpx", "-b:v", "3M", "-pix_fmt", "yuv420p", os.path.join(out_dir, "scene.webm")],
        check=True,
    )
    # 가짜 카메라용: Chromium이 안정적으로 읽는 y4m(무압축). 앱이 실제 카메라에 요청하는 1280×720 그대로,
    # 용량을 줄이려고 8fps (약 130MB).
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(FPS), "-i", frames,
         "-vf", "fps=8", "-pix_fmt", "yuv420p", os.path.join(out_dir, "scene.y4m")],
        check=True,
    )
    Image.open(os.path.join(tmp, f"f{int(4.5 * FPS):04d}.png")).save(os.path.join(out_dir, "scene_raised.png"))
    build_pan(tmp, n, out_dir)
    shutil.rmtree(tmp)

    meta = {
        "width": W, "height": H, "fps": FPS, "duration": DURATION,
        "faces": [{"cx": p["face"][0], "cy": p["face"][1], "w": p["faceW"], "drink": p["drink"]} for p in people],
        "events": [{"person": who, "start": t0, "end": t1} for who, t0, t1 in EVENTS],
    }
    with open(os.path.join(out_dir, "scene.json"), "w") as f:
        json.dump(meta, f, indent=2)
    print("완료:", out_dir)


# ───────── 폰이 움직이는 장면 (scene_pan.webm) ─────────
# scene.webm 과 같은 장면인데, 0.4~0.9초에 폰이 밀려 화면 전체가 왼쪽 위로 옮겨 간 뒤 그대로 멈춤.
# 움직이는 동안은 세지 않고, 멈춘 뒤 자리를 다시 맞춰서 그 뒤에 든 잔(3.5초~ 맥주, 8초~ 소주)을 제대로 세야 함.
# (자리를 다시 맞춘 직후 1.5초 동안 보이는 '잔처럼 보이는 것'은 처음부터 있던 물체로 기록되므로, 그 뒤에 잔을 듦)
PAN = (0.4, 0.9, -70, -15)  # (시작초, 끝초, 가로 이동 px, 세로 이동 px)


def pan_offset(t):
    t0, t1, dx, dy = PAN
    k = min(1.0, max(0.0, (t - t0) / (t1 - t0)))
    return int(round(dx * k)), int(round(dy * k))


def build_pan(frames_dir, n, out_dir):
    tmp = tempfile.mkdtemp()
    for i in range(n):
        src = Image.open(os.path.join(frames_dir, f"f{i:04d}.png"))
        frame = Image.new("RGB", (W, H), (46, 38, 34))
        frame.paste(src, pan_offset(i / FPS))
        frame.save(os.path.join(tmp, f"f{i:04d}.png"))
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(FPS), "-i", os.path.join(tmp, "f%04d.png"),
         "-c:v", "libvpx", "-b:v", "3M", "-pix_fmt", "yuv420p", os.path.join(out_dir, "scene_pan.webm")],
        check=True,
    )
    shutil.rmtree(tmp)


# ───────── 등지고 앉은 사람 장면 (scene_back.webm) ─────────
# 건너편 두 사람(멀리, 카메라를 봄) + 카메라 바로 앞에 등지고 앉은 한 사람(가깝게, 크게).
#   0~2.0초   : 앞사람이 뒤돌아 카메라를 봄 (자리 등록용)
#   3.0~6.8초 : 앞사람이 뒤돌아 얼굴을 보이며 맥주잔을 머리 오른쪽에 듦  → 앞사람 맥주 +1 기대
#               (분석이 1.5초에 한 번뿐인 느린 테스트 기기에서도 두 번은 확인되도록 3.8초)
#   9.0~12초  : 앞사람이 등진 채(얼굴 안 보임) 잔만 머리 왼쪽에 듦      → 세지 않음 기대
#               (첫 번째와 다른 위치·충분한 간격: '이미 센 잔'이나 '고정된 물체'가 아니라 얼굴이 없어서 안 세는지 확인)
#   건너편 두 사람은 잔을 들지 않음                                      → 0 기대
BACK_FAR = [(420, 190, 0.55), (860, 190, 0.55)]
BACK_NEAR = (1060, 430, 1.0)
BACK_TURNED = [(0.0, 2.0), (3.0, 6.8)]
BACK_RAISES = [(3.0, 6.8, 1.25), (9.0, 12.0, -1.25)]  # (시작, 끝, 얼굴 중심에서 잔까지 가로 거리 ÷ 얼굴 너비)


def build_back(face_path, cup_path, out_dir):
    person_src = Image.open(face_path).convert("RGB").crop(PERSON_CROP)
    cup_src = Image.open(cup_path).convert("RGB").crop(CUP_CROP)

    def person(s):
        pw, ph = int(person_src.width * s), int(person_src.height * s)
        img = person_src.resize((pw, ph), Image.LANCZOS)
        mask = Image.new("L", (pw, ph), 0)
        ImageDraw.Draw(mask).rounded_rectangle([6, 6, pw - 6, ph - 6], radius=int(40 * s), fill=255)
        return img, mask.filter(ImageFilter.GaussianBlur(6))

    bg = Image.new("RGB", (W, H), (46, 38, 34))
    d = ImageDraw.Draw(bg)
    for i in range(0, W, 160):
        d.rectangle([i, 0, i + 80, TABLE_Y], fill=(52, 43, 38))
    for fx, fy, s in BACK_FAR:
        img, mask = person(s)
        bg.paste(img, (int(fx - FACE_IN_CROP[0] * s), int(fy - FACE_IN_CROP[1] * s)), mask)
    d = ImageDraw.Draw(bg)
    d.rectangle([0, TABLE_Y - 120, W, H], fill=(112, 70, 40))  # 테이블 (건너편 사람의 가슴 아래를 가림)

    nx, ny, ns = BACK_NEAR
    near_img, near_mask = person(ns)
    near_pos = (int(nx - FACE_IN_CROP[0] * ns), int(ny - FACE_IN_CROP[1] * ns))
    face_w = FACE_W_IN_CROP * ns
    # 뒤통수: 얼굴 부분을 머리카락 색 타원으로 덮음
    back_img = near_img.copy()
    hd = ImageDraw.Draw(back_img)
    cx, cy = FACE_IN_CROP[0] * ns, FACE_IN_CROP[1] * ns
    hd.ellipse([cx - face_w * 0.62, cy - face_w * 0.85, cx + face_w * 0.62, cy + face_w * 0.75], fill=(92, 66, 40))
    back_img = back_img.filter(ImageFilter.GaussianBlur(1))

    rel_h, aspect = GLASSES["beer"]
    ch = int(face_w * rel_h)
    cup = cup_src.resize((int(ch / aspect), ch), Image.LANCZOS)

    def within(t, spans):
        return any(t0 <= t < t1 for t0, t1 in spans)

    tmp = tempfile.mkdtemp()
    n = int(DURATION * FPS)
    for i in range(n):
        t = i / FPS
        frame = bg.copy()
        frame.paste(near_img if within(t, BACK_TURNED) else back_img, near_pos, near_mask)
        for t0, t1, dx in BACK_RAISES:
            if t0 <= t < t1:
                frame.paste(cup, (int(nx + face_w * dx - cup.width / 2), int(ny + face_w * 1.0 - cup.height / 2)))
        frame.save(os.path.join(tmp, f"f{i:04d}.png"))
        if i == int(4.5 * FPS):
            frame.save(os.path.join(out_dir, "scene_back_turned.png"))
        if i == int(10.0 * FPS):
            frame.save(os.path.join(out_dir, "scene_back_back.png"))
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(FPS), "-i", os.path.join(tmp, "f%04d.png"),
         "-c:v", "libvpx", "-b:v", "3M", "-pix_fmt", "yuv420p", os.path.join(out_dir, "scene_back.webm")],
        check=True,
    )
    shutil.rmtree(tmp)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--face", required=True)
    ap.add_argument("--cup", required=True)
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "fixtures"))
    a = ap.parse_args()
    build(a.face, a.cup, a.out)
    build_back(a.face, a.cup, a.out)
