# Media fixtures

`clip.webm`: one second of ffmpeg's test pattern and a 440 Hz tone (VP8 and Opus, 160x120), made for `e2e/media-preview.spec.ts` with:

```sh
ffmpeg -f lavfi -i testsrc=size=160x120:rate=10 -f lavfi -i sine=frequency=440:sample_rate=48000 -t 1 -c:v libvpx -b:v 60k -c:a libopus -b:a 32k clip.webm
```

WebM, not MP4: Playwright's Chromium has no H.264.

`clip.m2ts`: a second of the same picture (H.264, 64x48) and two of the tone (AAC), as a camera's transport stream, whose clock starts at 1.8 seconds. For `apps/web/src/lib/viewers/video-length.test.ts`:

```sh
ffmpeg -f lavfi -i testsrc=size=64x48:rate=5:d=1 -f lavfi -i sine=frequency=440:sample_rate=48000:d=2 -c:v libx264 -pix_fmt yuv420p -preset veryslow -crf 40 -c:a aac -b:a 24k -f mpegts clip.m2ts
```

`clip.mov`, `clip.mp4` and `clip-pieces.mp4`: the same second and two, for the phones' reader of a video's header (`crates/hushos-core/src/tools/photo_said/tests.rs`) and as seeds of its fuzz target. The first says when and where as an iPhone does, with another date in its header; the second has the header's date alone; the third is a recording in pieces, which doesn't say its length:

```sh
clip() { ffmpeg -f lavfi -i testsrc=size=64x48:rate=5:d=1 -f lavfi -i sine=frequency=440:sample_rate=48000:d=2 -c:v libx264 -pix_fmt yuv420p -preset veryslow -crf 40 -c:a aac -b:a 24k -fflags +bitexact -flags:v +bitexact -flags:a +bitexact "$@"; }
clip -movflags use_metadata_tags -metadata com.apple.quicktime.creationdate=2026-11-30T16:20:05+0100 -metadata com.apple.quicktime.location.ISO6709=+51.5074-000.1275+011.000/ -metadata creation_time=2026-12-24T09:00:00Z clip.mov
clip -metadata creation_time=2026-11-30T15:20:05Z clip.mp4
clip -movflags frag_keyframe+empty_moov+default_base_moof clip-pieces.mp4
```
