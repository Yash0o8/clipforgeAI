"""Real ffmpeg rendering.

These run actual encodes. They are the only tests that prove the product works:
everything else can pass while the exported file is unplayable. They are skipped
(not failed) when ffmpeg is absent so the suite still runs on a machine without it.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from app.pipeline.render import (
    RenderError,
    RenderRequest,
    _build_cues,
    _build_filter_graph,
    _keep_intervals,
    _parse_resolution,
    estimate_size_bytes,
    render_clip,
)
from app.storage import probe, run_ffmpeg


def read_dimensions(path) -> tuple[int, int]:
    return probe(path).width, probe(path).height


# --- Command construction ---------------------------------------------------


def test_resolution_parsing():
    assert _parse_resolution("1080x1920") == (1080, 1920)
    assert _parse_resolution("1920x1080") == (1920, 1080)


def test_resolution_parsing_defaults_on_garbage():
    assert _parse_resolution("nonsense") == (1080, 1920)


def test_resolution_forced_even():
    """yuv420p requires even dimensions; an odd one fails the encode outright."""
    width, height = _parse_resolution("1081x1921")

    assert width % 2 == 0
    assert height % 2 == 0


def test_size_estimate_scales_with_pixels_and_time():
    small = estimate_size_bytes(10, 1080, 1920, "mp4")
    large = estimate_size_bytes(60, 1080, 1920, "mp4")

    assert large > small


# --- Validation -------------------------------------------------------------


def test_missing_source_is_an_error(tmp_path):
    request = RenderRequest(
        source=tmp_path / "does-not-exist.mp4",
        output=tmp_path / "out.mp4",
        start_sec=0,
        end_sec=5,
    )

    with pytest.raises(RenderError, match="missing"):
        render_clip(request)


def test_empty_window_is_rejected(sample_video, tmp_path):
    request = RenderRequest(
        source=sample_video,
        output=tmp_path / "out.mp4",
        start_sec=5,
        end_sec=5,
    )

    with pytest.raises(RenderError, match="empty"):
        render_clip(request)


# --- Real renders -----------------------------------------------------------


def test_plain_cut_produces_a_playable_mp4(sample_video, tmp_path):
    output = tmp_path / "cut.mp4"

    render_clip(
        RenderRequest(
            source=sample_video,
            output=output,
            start_sec=1.0,
            end_sec=4.0,
            aspect_ratio="16:9",
            resolution="640x360",
            burn_captions=False,
        )
    )

    assert output.exists()
    assert output.stat().st_size > 0

    info = probe(output)
    assert info.has_video
    # The cut must land close to 3s. Allow tolerance: container timing is not
    # frame-exact, but an 8-second output would mean -ss was ignored.
    assert 2.5 <= info.duration_sec <= 4.0


def test_vertical_refit_changes_the_dimensions(sample_video, tmp_path):
    """The source is 640x360; a 9:16 render must come back 1080x1920."""
    output = tmp_path / "vertical.mp4"

    render_clip(
        RenderRequest(
            source=sample_video,
            output=output,
            start_sec=0.5,
            end_sec=3.5,
            aspect_ratio="9:16",
            resolution="1080x1920",
            burn_captions=False,
        )
    )

    width, height = read_dimensions(output)
    assert (width, height) == (1080, 1920)


def test_square_refit(sample_video, tmp_path):
    output = tmp_path / "square.mp4"

    render_clip(
        RenderRequest(
            source=sample_video,
            output=output,
            start_sec=0.5,
            end_sec=3.0,
            aspect_ratio="1:1",
            resolution="1080x1080",
            burn_captions=False,
        )
    )

    assert read_dimensions(output) == (1080, 1080)


def test_audio_survives_the_cut(sample_video, tmp_path):
    output = tmp_path / "audio.mp4"

    render_clip(
        RenderRequest(
            source=sample_video,
            output=output,
            start_sec=0.5,
            end_sec=3.0,
            aspect_ratio="16:9",
            resolution="640x360",
            burn_captions=False,
        )
    )

    assert probe(output).has_audio


def test_faststart_puts_the_moov_atom_first(sample_video, tmp_path):
    """Without +faststart a served MP4 will not start playing before fully
    downloading, which looks like a broken export to the user."""
    output = tmp_path / "faststart.mp4"

    render_clip(
        RenderRequest(
            source=sample_video,
            output=output,
            start_sec=0.5,
            end_sec=2.5,
            aspect_ratio="16:9",
            resolution="640x360",
            burn_captions=False,
        )
    )

    # mp4 layout: ftyp then moov, both near the front of the file.
    head = output.read_bytes()[:4096]
    assert b"ftyp" in head
    assert b"moov" in head
    assert head.index(b"moov") < head.index(b"mdat")


def test_burned_captions_produce_a_larger_file(sample_video, tmp_path):
    """Burned text must actually reach the pixels, not just be accepted silently."""
    plain = tmp_path / "plain.mp4"
    captioned = tmp_path / "captioned.mp4"

    render_clip(
        RenderRequest(
            source=sample_video,
            output=plain,
            start_sec=0.5,
            end_sec=3.0,
            aspect_ratio="16:9",
            resolution="640x360",
            burn_captions=False,
            caption_text="This text must be burned into the picture",
        )
    )
    render_clip(
        RenderRequest(
            source=sample_video,
            output=captioned,
            start_sec=0.5,
            end_sec=3.0,
            aspect_ratio="16:9",
            resolution="640x360",
            burn_captions=True,
            caption_text="This text must be burned into the picture",
        )
    )

    assert captioned.stat().st_size > plain.stat().st_size


@pytest.mark.parametrize("preset_id", ["clean", "bold", "karaoke", "minimal", "creator"])
def test_every_caption_preset_renders(sample_video, tmp_path, preset_id):
    """A preset that libass rejects would fail at export time for the user."""
    output = tmp_path / f"{preset_id}.mp4"

    render_clip(
        RenderRequest(
            source=sample_video,
            output=output,
            start_sec=0.5,
            end_sec=2.5,
            aspect_ratio="9:16",
            resolution="1080x1920",
            burn_captions=True,
            caption_preset_id=preset_id,
            caption_text="The mistake is opening with your logo",
        )
    )

    assert output.exists() and output.stat().st_size > 0
    assert probe(output).has_video


def test_karaoke_uses_transcript_word_timings(sample_video, tmp_path):
    output = tmp_path / "karaoke.mp4"

    render_clip(
        RenderRequest(
            source=sample_video,
            output=output,
            start_sec=0.5,
            end_sec=4.0,
            aspect_ratio="9:16",
            resolution="1080x1920",
            burn_captions=True,
            caption_preset_id="karaoke",
            caption_text="one two three four",
            transcript=[
                {
                    "startSec": 0.5,
                    "endSec": 4.0,
                    "text": "one two three four",
                    "words": [
                        {"startSec": 0.5, "endSec": 1.5, "text": "one"},
                        {"startSec": 1.5, "endSec": 2.5, "text": "two"},
                        {"startSec": 2.5, "endSec": 3.2, "text": "three"},
                        {"startSec": 3.2, "endSec": 4.0, "text": "four"},
                    ],
                }
            ],
        )
    )

    assert output.exists() and output.stat().st_size > 0


def test_webm_render(sample_video, tmp_path):
    output = tmp_path / "out.webm"

    render_clip(
        RenderRequest(
            source=sample_video,
            output=output,
            start_sec=0.5,
            end_sec=2.0,
            aspect_ratio="9:16",
            resolution="1080x1920",
            fmt="webm",
            burn_captions=False,
        )
    )

    assert output.exists()
    assert probe(output).has_video


def test_progress_is_reported(sample_video, tmp_path):
    seen: list[float] = []

    render_clip(
        RenderRequest(
            source=sample_video,
            output=tmp_path / "progress.mp4",
            start_sec=0.5,
            end_sec=3.0,
            aspect_ratio="16:9",
            resolution="640x360",
            burn_captions=False,
        ),
        on_progress=seen.append,
    )

    assert seen, "expected at least one progress tick"
    assert all(value >= 0 for value in seen)


def test_cancellation_stops_the_render(sample_video, tmp_path):
    output = tmp_path / "cancelled.mp4"

    with pytest.raises(RuntimeError, match="cancelled"):
        render_clip(
            RenderRequest(
                source=sample_video,
                output=output,
                start_sec=0.0,
                end_sec=6.0,
                aspect_ratio="1080x1920",
                resolution="1080x1920",
                burn_captions=False,
            ),
            cancel=lambda: True,
        )


def test_probe_reports_real_values(sample_video):
    info = probe(sample_video)

    assert info.duration_sec > 5
    assert info.width == 640
    assert info.height == 360
    assert info.has_audio
    assert info.has_video


def test_probe_serialises_with_frontend_names(sample_video):
    payload = probe(sample_video).to_dict()

    assert "durationSec" in payload
    assert "hasAudio" in payload
    json.dumps(payload)  # must be JSON-safe


# --- Export feature regressions ---------------------------------------------


def test_preview_render_is_480p_and_playable(sample_video, tmp_path):
    """Quick preview must really be a cheap 480-class encode, not an HD render."""
    output = tmp_path / "quick-preview.mp4"

    render_clip(
        RenderRequest(
            source=sample_video,
            output=output,
            start_sec=0.5,
            end_sec=3.0,
            aspect_ratio="16:9",
            resolution="854x480",
            preview=True,
            burn_captions=False,
        )
    )

    info = probe(output)
    assert (info.width, info.height) == (854, 480)
    assert info.has_video and info.has_audio
    assert 2.0 <= info.duration_sec <= 3.2


def test_auto_zoom_builds_punch_in_and_renders(sample_video, tmp_path):
    """A spike at source 3.2s in a clip starting at 2s must punch in at 1.2s."""
    request = RenderRequest(
        source=sample_video,
        output=tmp_path / "zoom.mp4",
        start_sec=2.0,
        end_sec=5.0,
        aspect_ratio="9:16",
        resolution="360x640",
        burn_captions=False,
        render_mode="gaming",
        auto_zoom=True,
        audio_spikes=[{"t": 3.2, "strength": 0.8}],
    )

    graph, _ = _build_filter_graph(request, 360, 640)
    assert "crop=" in graph
    assert r"between(t\,0.850\,2.150)" in graph

    render_clip(request)
    assert probe(request.output).has_video


def test_face_tracked_auto_zoom_renders(sample_video, tmp_path):
    """Face-tracking crop expressions must be escaped before ffmpeg sees them."""
    request = RenderRequest(
        source=sample_video,
        output=tmp_path / "face-zoom.mp4",
        start_sec=0.5,
        end_sec=3.5,
        aspect_ratio="9:16",
        resolution="360x640",
        burn_captions=False,
        render_mode="podcast",
        auto_zoom=True,
        face_tracks=[
            {"t": 1.0, "cx": 0.45, "cy": 0.38},
            {"t": 3.0, "cx": 0.55, "cy": 0.42},
        ],
    )

    graph, _ = _build_filter_graph(request, 360, 640)
    assert "crop=iw*(" in graph
    assert r"lt(t\,2.500)" in graph

    render_clip(request)
    assert probe(request.output).has_video


def test_dead_air_removal_shortens_render_and_splits_captions(sample_video, tmp_path):
    """Removed gaps must shrink the file and split, not delete, spanning cues."""
    request = RenderRequest(
        source=sample_video,
        output=tmp_path / "no-dead-air.mp4",
        start_sec=0.5,
        end_sec=5.5,
        aspect_ratio="16:9",
        resolution="320x180",
        burn_captions=True,
        caption_text="Keep this caption visible",
        dead_air_removal=True,
        dead_air_intervals=[{"startSec": 2.0, "endSec": 4.0}],
    )

    keeps = _keep_intervals(request)
    assert keeps == [(0.0, 1.5), (3.5, 5.0)]

    cues = _build_cues(request, 320, 180, keeps=keeps)
    assert len(cues) >= 2
    assert cues[0].start < 0.2
    assert cues[-1].end <= 3.1
    assert all(cue.text == "Keep this caption visible" for cue in cues)

    render_clip(request)
    info = probe(request.output)
    assert info.has_video
    assert 2.4 <= info.duration_sec <= 3.4


def test_watermark_drawtext_is_controlled_by_the_render_flag(sample_video, tmp_path):
    request = RenderRequest(
        source=sample_video,
        output=tmp_path / "branded.mp4",
        start_sec=0.5,
        end_sec=2.5,
        aspect_ratio="16:9",
        resolution="320x180",
        burn_captions=False,
        watermark_text="ClipForge Free",
    )

    branded, _ = _build_filter_graph(request, 320, 180)
    assert "drawtext=text='ClipForge Free'" in branded

    request.watermark_text = None
    clean, _ = _build_filter_graph(request, 320, 180)
    assert "drawtext" not in clean


def test_facecam_pip_overlay_renders_in_gaming_mode(sample_video, tmp_path):
    """The manual facecam asset must survive into the encoded file."""
    request = RenderRequest(
        source=sample_video,
        output=tmp_path / "facecam.mp4",
        start_sec=0.5,
        end_sec=3.0,
        aspect_ratio="16:9",
        resolution="320x180",
        burn_captions=False,
        render_mode="gaming",
        facecam_enabled=True,
        facecam_source=sample_video,
        facecam_box={"x": 0.7, "y": 0.05, "w": 0.25, "h": 0.25},
    )

    graph, _ = _build_filter_graph(request, 320, 180)
    assert "overlay=" in graph

    render_clip(request)
    info = probe(request.output)
    assert (info.width, info.height) == (320, 180)
    assert info.has_video


def test_failed_export_payload_escapes_zoom_expression_commas(sample_video):
    """Regression for the ffmpeg 'Trailing garbage after a filter' export bug.

    The failed job used auto-zoom + captions + dead-air removal. Its
    ``between(t,...)`` commas reached the filtergraph parser unescaped, which
    split the crop expression into several bogus filters.
    """
    request = RenderRequest(
        source=sample_video,
        output=Path("output.mp4"),
        start_sec=2274.54,
        end_sec=2311.38,
        aspect_ratio="9:16",
        resolution="480x854",
        burn_captions=True,
        caption_preset_id="split_center",
        caption_text="kllkkllkl",
        render_mode="podcast",
        preview=True,
        auto_zoom=True,
        dead_air_removal=True,
        dead_air_intervals=[{"startSec": 2284.54, "endSec": 2286.54}],
        hook_banner="RAFTAR HAD TOLD ME THAT",
        frame_rate=30,
    )

    graph, maps = _build_filter_graph(request, 480, 854)
    assert r"between(t\,0.000\,36.840)" in graph
    assert r"1.0300\,1.0200" in graph
    # A bare comma inside the crop expression is the exact failure signature.
    assert "between(t,0.000,36.840)" not in graph
    assert "[kept_v]" in graph  # dead-air trim must still be applied
    assert maps == ["-map", "[vout]", "-map", "[kept_a]"]


def test_shorts_top_band_centers_captions_and_renders(sample_video, tmp_path):
    """Auto Shorts stacks face over gameplay and centers the transcript."""
    request = RenderRequest(
        source=sample_video,
        output=tmp_path / "shorts-top.mp4",
        start_sec=0.5,
        end_sec=3.0,
        aspect_ratio="9:16",
        resolution="240x426",
        burn_captions=True,
        caption_preset_id="creator",
        caption_text="Center transcript caption",
        render_mode="shorts_facecam",
        shorts_layout="top_band",
        face_tracks=[
            {"t": 1.0, "cx": 0.42, "cy": 0.32, "w": 0.2, "h": 0.2},
            {"t": 2.0, "cx": 0.44, "cy": 0.34, "w": 0.2, "h": 0.2},
        ],
    )

    graph, _ = _build_filter_graph(request, 240, 426)
    assert "[face][game]vstack=inputs=2" in graph
    assert "subtitles=" in graph
    assert graph.index("vstack") < graph.index("subtitles=")

    ass_text = request._ass_path.read_text(encoding="utf-8")  # type: ignore[attr-defined]
    assert re.search(r",-?1,0,0,0,100,100,0,0,[13],[\d.]+,[\d.]+,5,", ass_text)

    render_clip(request)
    info = probe(request.output)
    assert (info.width, info.height) == (240, 426)
    assert info.has_video


def test_shorts_corner_pip_renders(sample_video, tmp_path):
    """The corner-face variant must overlay a correctly sized face crop."""
    request = RenderRequest(
        source=sample_video,
        output=tmp_path / "shorts-pip.mp4",
        start_sec=0.5,
        end_sec=3.0,
        aspect_ratio="9:16",
        resolution="240x426",
        burn_captions=False,
        render_mode="shorts_facecam",
        shorts_layout="corner_pip",
        facecam_box={"x": 0.68, "y": 0.05, "w": 0.28, "h": 0.24},
        face_tracks=[{"t": 1.0, "cx": 0.48, "cy": 0.38}],
    )

    graph, _ = _build_filter_graph(request, 240, 426)
    assert "split=2[shorts_game_src][shorts_face_src]" in graph
    assert "overlay=162:20" in graph
    assert "vstack" not in graph

    render_clip(request)
    info = probe(request.output)
    assert (info.width, info.height) == (240, 426)
    assert info.has_video
