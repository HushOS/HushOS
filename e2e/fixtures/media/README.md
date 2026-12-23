# Media fixtures

`clip.webm`: one second of ffmpeg's test pattern and a 440 Hz tone (VP8 and Opus, 160x120), made for `e2e/media-preview.spec.ts` with:

```sh
ffmpeg -f lavfi -i testsrc=size=160x120:rate=10 -f lavfi -i sine=frequency=440:sample_rate=48000 -t 1 -c:v libvpx -b:v 60k -c:a libopus -b:a 32k clip.webm
```

WebM, not MP4: Playwright's Chromium has no H.264.

`clip.m2ts`: a second of the same picture (H.264, 64x48) and two of the tone (AAC), as a camera's transport stream, whose clock starts at 1.8 seconds. For `apps/web/src/lib/viewers/video-length.test.ts`:

```sh
ffmpeg -f lavfi -i testsrc=size=64x48:rate=5:d=1 -f lavfi -i sine=frequency=440:sample_rate=48000:d=2 -c:v libx264 -preset veryslow -crf 40 -c:a aac -b:a 24k -f mpegts clip.m2ts
```
