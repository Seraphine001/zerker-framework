"""Read-only checks for a rendered video, an SRT, and optional locked inputs."""

from argparse import ArgumentParser
from fractions import Fraction
from hashlib import sha256
import json
from pathlib import Path
import re
import sys

TIME = r"(\d{2,}:[0-5]\d:[0-5]\d,\d{3})"
SRT_RANGE = re.compile(rf"^{TIME}\s+-->\s+{TIME}(?:\s+.*)?$")
MS = Fraction(1, 1000)


def srt_time(value):
    hours, minutes, remainder = value.split(":")
    seconds, milliseconds = remainder.split(",")
    return int(hours) * 3600 + int(minutes) * 60 + int(seconds) + int(milliseconds) * MS


def parse_srt(file):
    blocks = re.split(r"\n\s*\n", file.read_text(encoding="utf-8-sig").strip())
    cues = []
    end = Fraction(0)
    for index, block in enumerate(blocks, start=1):
        lines = block.splitlines()
        span = SRT_RANGE.fullmatch(lines[1].strip()) if len(lines) >= 3 else None
        if not span or not lines[0].strip().isdigit() or not "".join(lines[2:]).strip():
            raise ValueError(f"SRT cue {index} is missing its index, timestamps, or text")
        start, stop = map(srt_time, span.groups())
        if start < end or stop <= start:
            raise ValueError(f"SRT cue {index} overlaps a previous cue or has invalid duration")
        cues.append((start, stop, " ".join(line.strip() for line in lines[2:])))
        end = stop
    return cues


def decode_picture(av, path):
    with av.open(str(path)) as media:
        if not media.streams.video:
            raise ValueError("Video stream is missing")
        stream = media.streams.video[0]
        count = 0
        first = last = None
        last_step = Fraction(0)
        for frame in media.decode(stream):
            if frame.is_corrupt or frame.pts is None or frame.time_base is None:
                raise ValueError(f"Missing PTS or corrupt video frame at index {count}")
            time = frame.pts * frame.time_base
            if last is None:
                first = time
            else:
                last_step = time - last
                if last_step <= 0:
                    raise ValueError(f"Video timestamps are not increasing at frame {count}")
            count += 1
            last = time
        if not count:
            raise ValueError("No decodable video frames")
        tail = (getattr(frame, "duration", 0) or 0) * frame.time_base
        if tail <= 0:
            tail = last_step or (1 / stream.average_rate if stream.average_rate else 0)
        if tail <= 0:
            raise ValueError("Could not determine the last displayed frame duration")
        return (stream.width, stream.height), stream.average_rate, count, last - first + tail


def decode_sound(av, path):
    with av.open(str(path)) as media:
        if not media.streams.audio:
            raise ValueError(f"No audio stream in {path.name}")
        signature = None
        count = 0
        digest = sha256()
        for frame in media.decode(audio=0):
            if frame.is_corrupt:
                raise ValueError(f"Corrupt audio frame in {path.name}")
            shape = (frame.sample_rate, frame.layout.name, frame.format.name.rstrip("p"))
            if signature is not None and signature != shape:
                raise ValueError(f"Decoded audio format changes midstream in {path.name}")
            signature = shape
            values = frame.to_ndarray()
            # Hash packed sample order so the result is independent of decoded frame sizes.
            digest.update((values.T if frame.format.is_planar else values).tobytes())
            count += frame.samples
        if not count:
            raise ValueError(f"No decodable audio samples in {path.name}")
        return signature, count, digest.hexdigest()


def check_timing(path, cues):
    reference = json.loads(path.read_text(encoding="utf-8-sig"))
    locked = reference["captions"]
    if len(locked) != len(cues):
        raise ValueError(f"Expected {len(locked)} SRT cues, got {len(cues)}")
    for index, ((start, stop, text), caption) in enumerate(zip(cues, locked), start=1):
        expected_start = Fraction(str(caption["start"]))
        expected_stop = Fraction(str(caption["end"]))
        if abs(start - expected_start) > MS or abs(stop - expected_stop) > MS:
            raise ValueError(f"SRT cue {index} differs from locked timing")
        if "".join(text.split()) != "".join(caption["text"].split()):
            raise ValueError(f"SRT cue {index} differs from locked text")


def verify(args):
    try:
        import av
    except ImportError as exc:
        raise ValueError("Run with a local Python environment that provides PyAV and NumPy") from exc
    size, fps, frames, duration = decode_picture(av, args.video)
    signature, samples, digest = decode_sound(av, args.video)
    captions = parse_srt(args.srt)
    if captions[-1][1] > duration + MS:
        raise ValueError("The final subtitle ends after the video")
    if args.size and args.size != f"{size[0]}x{size[1]}":
        raise ValueError(f"Video size does not match {args.size}")
    if args.fps and fps != Fraction(args.fps):
        raise ValueError(f"Video frame rate does not match {args.fps}")
    if args.frames is not None and frames != args.frames:
        raise ValueError(f"Expected {args.frames} decoded frames, got {frames}")
    if args.timing:
        check_timing(args.timing, captions)
    if args.baseline and (signature, samples, digest) != decode_sound(av, args.baseline):
        raise ValueError("Decoded audio differs from baseline")
    return {
        "video": args.video.name, "size": size, "fps": str(fps), "decoded_frames": frames,
        "seconds": round(float(duration), 6), "srt_cues": len(captions),
        "srt_matches_locked_timing_and_text": True if args.timing else None,
        "audio_samples_per_channel": samples, "decoded_audio_sha256": digest,
        "decoded_audio_matches_baseline": True if args.baseline else None,
    }


def main():
    cli = ArgumentParser(description=__doc__)
    cli.add_argument("--video", required=True, type=Path)
    cli.add_argument("--srt", required=True, type=Path)
    cli.add_argument("--baseline", type=Path, help="Prior approved export with the same locked audio")
    cli.add_argument("--timing", type=Path, help="JSON containing captions with start, end, and text")
    cli.add_argument("--size", help="Expected canvas size, e.g. 720x1280")
    cli.add_argument("--fps", help="Expected nominal frame rate, e.g. 24 or 30000/1001")
    cli.add_argument("--frames", type=int, help="Expected decoded frame count when the cut is locked")
    args = cli.parse_args()
    try:
        print(json.dumps(verify(args), ensure_ascii=False, indent=2))
    except (OSError, ValueError, TypeError, KeyError) as exc:
        print(f"Verification failed: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
