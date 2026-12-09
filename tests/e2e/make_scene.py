"""자동 테스트용 가짜 술자리 영상을 만듭니다.

세 사람(같은 인물 사진을 크기·위치만 다르게 배치)이 앉아 있고, 각자 앞 테이블에 잔이 놓여 있습니다.
  - 4.0~6.0초: 3번(오른쪽) 사람이 잔을 어깨 높이로 들어 보여줌  → 3번 +1 기대
  - 8.0~9.6초: 1번(왼쪽) 사람이 잔을 들어 보여줌                → 1번 +1 기대
  - 2번(가운데 뒤쪽)은 잔을 들지 않음                             → 0 기대

사용법:
  python3 tests/e2e/make_scene.py --face astronaut.png --cup coffee.png --out tests/e2e/fixtures
  (이미지는 scikit-image 의 공개 샘플 데이터 skimage/data/astronaut.png, coffee.png 를 사용했습니다.
   pip download scikit-image --no-deps 로 받은 .whl 을 unzip 하면 들어 있습니다.)

결과: scene.webm (영상 파일 모드용), scene.y4m (가짜 카메라용), scene.json (정답 위치)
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
    # (얼굴 중심 x, 얼굴 중심 y, 배율)
    (250, 250, 0.85),
    (650, 205, 0.6),
    (1040, 250, 0.85),
]
TABLE_Y = 470
EVENTS = [
    # (사람 번호, 시작초, 끝초)
    (2, 4.0, 6.0),
    (0, 8.0, 9.6),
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
    for idx, (fx, fy, s) in enumerate(PEOPLE):
        pw, ph = int(person_src.width * s), int(person_src.height * s)
        img = person_src.resize((pw, ph), Image.LANCZOS)
        # 사진 테두리가 너무 도드라지지 않게 가장자리를 부드럽게
        mask = Image.new("L", (pw, ph), 0)
        ImageDraw.Draw(mask).rounded_rectangle([6, 6, pw - 6, ph - 6], radius=int(40 * s), fill=255)
        mask = mask.filter(ImageFilter.GaussianBlur(6))
        x0 = int(fx - FACE_IN_CROP[0] * s)
        y0 = int(fy - FACE_IN_CROP[1] * s)
        face_w = FACE_W_IN_CROP * s
        people.append({"img": img, "mask": mask, "pos": (x0, y0), "face": (fx, fy), "faceW": face_w, "scale": s})
        bg.paste(img, (x0, y0), mask)

    # 테이블(사람의 아랫부분을 가림)
    d = ImageDraw.Draw(bg)
    d.rectangle([0, TABLE_Y, W, H], fill=(112, 70, 40))
    for i in range(0, H - TABLE_Y, 18):
        d.line([0, TABLE_Y + i, W, TABLE_Y + i + 6], fill=(100, 62, 35), width=2)

    def cup_img(scale):
        cw, ch = int(cup_src.width * scale), int(cup_src.height * scale)
        return cup_src.resize((cw, ch), Image.LANCZOS)

    def cup_positions(t):
        out = []
        for idx, p in enumerate(people):
            fx, fy = p["face"]
            s = p["scale"]
            cup = cup_img(0.42 * s)
            table_pos = (int(fx - cup.width / 2), int(TABLE_Y + 25 * s))
            raised_pos = (int(fx + p["faceW"] * 1.25 - cup.width / 2), int(fy + p["faceW"] * 0.65))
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
    # 가짜 카메라용: Chromium이 안정적으로 읽는 y4m(무압축). 용량을 줄이려고 960×540, 10fps.
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(FPS), "-i", frames,
         "-vf", "scale=960:540,fps=10", "-pix_fmt", "yuv420p", os.path.join(out_dir, "scene.y4m")],
        check=True,
    )
    Image.open(os.path.join(tmp, f"f{int(4.5 * FPS):04d}.png")).save(os.path.join(out_dir, "scene_raised.png"))
    shutil.rmtree(tmp)

    meta = {
        "width": W, "height": H, "fps": FPS, "duration": DURATION,
        "faces": [{"cx": p["face"][0], "cy": p["face"][1], "w": p["faceW"]} for p in people],
        "events": [{"person": who, "start": t0, "end": t1} for who, t0, t1 in EVENTS],
    }
    with open(os.path.join(out_dir, "scene.json"), "w") as f:
        json.dump(meta, f, indent=2)
    print("완료:", out_dir)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--face", required=True)
    ap.add_argument("--cup", required=True)
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "fixtures"))
    a = ap.parse_args()
    build(a.face, a.cup, a.out)
