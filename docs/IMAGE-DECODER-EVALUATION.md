# Image decoder evaluation

Common Thread applies an 8 MiB input limit and a 4,000,000 pixel limit.
A decoder must also bound its own work and memory. A pixel limit alone
cannot bound scratch space, decompression, or the number of progressive
JPEG scans.

## jSquash compatibility probe

The probe used `@jsquash/jpeg@1.6.0` and `@jsquash/png@3.1.1`. It loaded the
packaged decoder binaries with static WebAssembly imports in local workerd
via Wrangler 4.169.0. It used the repository's Workers compatibility date
and the `nodejs_compat` flag. In Node 26.14.0, it loaded the same binaries
with `WebAssembly.compile`. Cloudflare documents static module loading for
Workers. [Workers WebAssembly documentation](https://developers.cloudflare.com/workers/runtime-apis/webassembly/)

| Synthetic input | Local workerd | Node |
| --- | --- | --- |
| 8 by 8 RGB PNG | Returned RGBA | Returned the same RGBA sample |
| 8 by 8 RGB JPEG | Returned RGBA | Returned the same RGBA sample |
| PNG and JPEG with 10,000 by 10,000 pixel headers | Rejected before decode | Rejected before decode |
| Truncated PNG and JPEG headers | Rejected before decode | Rejected before decode |

The oversized and truncated inputs were rejected by Common Thread's
dimension check. The probe did not measure CPU use or scratch memory. The
shipped PNG binary has no declared linear memory maximum. The JPEG binary
declares a 2 GiB maximum. Both rely on the host to constrain allocation.
Workers has a much smaller memory limit for the entire isolate.
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/#memory)

## Decision

Leave these packaged binaries out of ingest. Evaluate a WebAssembly build
with an explicit memory maximum and codec limits for decompression,
dimensions, and progressive scans. The zune codecs expose these options.
Their default limits need review before use.
[zune decoder options](https://docs.rs/zune-core/latest/zune_core/options/struct.DecoderOptions.html)

Measure peak memory and CPU with concurrent decodes in workerd and Node.
Include normal PNG and JPEG, progressive JPEG, malformed image data after a
valid header, and inputs near the byte and pixel limits. Route a rejected
decode through ingest and verify that SHA-256 and the coverage status remain
available, as required by the collection behavior in paper section 4.5.1.

## Bounded zune probe

The optional probe uses the pinned zune PNG and JPEG decoders. The
WebAssembly instance limits linear memory to 48 MiB. The probe checks
encoded size before allocating the input buffer. It checks width, height,
and pixel count before decoding pixels. The config also limits PNG
inflation and progressive JPEG scans. The probe accepts only images that
the codec emits as 8-bit RGBA. The grayscale PNG fixture is rejected.
If a production decoder declines an unsupported color format, the ingest
path must record the missing decode and preserve SHA-256.

Both Node 26 and local workerd produced matching RGBA samples on the
small synthetic PNG, baseline JPEG, and progressive JPEG. Both rejected
an oversized image, an input above 8 MiB, and damaged bodies after valid
headers. Both refused to grow linear memory beyond 48 MiB.

| 4,000,000-pixel fixture | Wasm linear memory after decode | Local elapsed time observed |
| --- | ---: | ---: |
| PNG | 27.9 MiB | 24 to 75 ms |
| Baseline JPEG | 16.5 MiB | 15 to 32 ms |
| Progressive JPEG | 39.5 MiB | 56 to 109 ms |

These single-machine measurements include WebAssembly instance creation.
They omit feature hashing, body buffering, and production CPU accounting.
Two overlapping requests completed in local workerd. The test reports
linear memory per instance. It does not measure the isolate's memory
under load. The probe creates one instance per request, so it overstates
the memory that ingest holds. Ingest shares one instance per isolate (see
the decision below). The ingest rejection path preserves SHA-256 and
coverage with the selected decoder; runtime CPU budgets for
representative inputs are not measured. The zune
probe runs the shared feature extraction path and checks that accepted
fixtures get perceptual hashes and palette data. A grayscale rejection and
a pixel-limit rejection keep SHA-256 and report a failed decode in both
runtimes. An ingest integration test separately verifies that the current
path saves the hash and records the failure when a decoder rejects an image.

The decoded RGBA bytes, dHash, and SHA-256 matched across both runtimes.
The floating-point pHash differed by four bits on the solid-color fixtures
and 12 bits on the 64 by 64 gradient. It matched on the textured fixture.
The flat colors and the smooth gradient both have many mathematically zero
DCT coefficients. Floating-point rounding can put those coefficients on
different sides of the median in each runtime.

### Fixed-point pHash candidate

The local probe also computes a pHash with a fixed integer cosine table
and exact integer arithmetic. The result matched in Node and workerd for
all five decoded fixtures. The solid fixtures have 63 zero AC coefficients.
The smooth gradient has 55 zero AC coefficients and eight negative AC
coefficients. The median is zero in both cases. The hash sets bits only for
coefficients above the median. Only the DC bit is set in these fixtures.

In a separate Node check, reversing the gradient along both axes changed
the candidate hash from `8000000000000000` to `d580008000800080`.
The textured fixture matched its existing pHash. Compare the current and
candidate algorithms on a broader photo corpus before enabling the
candidate. Version any change to persisted output.

### Photo comparison

The photo runner uses four pinned scikit-image photographs with SHA-256
checks. It compares each RGB PNG with a quality-65 JPEG and a PNG resized
to 75 percent. It also compares all six pairs of different originals.
[scikit-image fixture credits](https://scikit-image.org/docs/0.20.x/api/skimage.data.html)

The current and fixed-point pHashes matched across Node and local workerd
for all 12 decoded inputs. The runner checks that each algorithm gives
the same hash in both runtimes. It records whether the candidate also
matches the current hash. Both algorithms produced identical hashes for
all 12 inputs in this run.

| Photo | JPEG distance | Resize distance |
| --- | ---: | ---: |
| Astronaut | 0 | 2 |
| Chelsea | 2 | 2 |
| Hubble deep field | 4 | 8 |
| Rocket | 2 | 6 |

The resized Hubble and rocket pairs fall in the current `similar` band.
They exceed the five-bit cutoff for `near_identical` even though each pair
comes from the same original. Distances between different originals ranged
from 32 to 36 bits. These four photos and two transformations give a small
comparison. They do not establish accuracy for a production corpus or
resolve the ties observed with the synthetic fixtures.

### Feature cost at the pixel limit

The feature cost probe uses a synthetic texture at 2,000 by 2,000 pixels.
It encodes that texture as RGB PNG, baseline JPEG, and progressive JPEG.
The samples use Node 26.14 and local workerd via Wrangler 4.169 on an
Apple A18 Pro. Each runtime runs one warmup and three measured trials
per format.

| Fixture | Encoded MiB | Wasm linear MiB | Node decode / features, ms | workerd decode / features, ms |
| --- | ---: | ---: | ---: | ---: |
| Textured PNG | 0.78 | 30.3 | 17 / 112 | 20 / 84 |
| Textured baseline JPEG | 4.58 | 21.0 | 73 / 146 | 76 / 140 |
| Textured progressive JPEG | 4.47 | 43.9 | 119 / 189 | 132 / 195 |

The times are medians. Feature time includes decode, SHA-256 of the
encoded bytes, EXIF parsing, dHash, the current pHash, and palette
extraction. The probe checks matching RGBA digests, dHashes, fixed-point
pHashes, and palette counts in both runtimes. It measures feature time
before computing the RGBA digest and fixed-point pHash for comparison.

A PNG request and a progressive JPEG request submitted together to
local workerd returned features in 293 ms total on this run. Linear
memory is the allocation reported per Wasm instance after decode. The
probe measures neither isolate-wide peak memory nor production CPU
usage. The progressive JPEG reached 43.9 MiB of the 48 MiB per-instance
limit. If two decodes hold that allocation at the same time in one
isolate, they use about 88 MiB of Wasm memory. The RGBA view uses that
same memory. The 128 MB isolate limit also includes the JavaScript heap
and its input buffers. The PNG and JPEG test did not measure two
progressive JPEGs in one isolate.
[Workers memory limit](https://developers.cloudflare.com/workers/platform/limits/#memory)

This probe cost does not apply to ingest, which keeps one instance per
isolate and runs the decode and all pixel reads in one synchronous section.
Peak decoder memory there is bounded by the single 48 MiB instance, however
many images or requests overlap. Two things stay unmeasured: the total
isolate memory (JavaScript heap, input buffers and the retained Wasm memory)
under production load, and CPU time on representative inputs.

### Concurrent progressive JPEGs

The runner also sends 1, 2, 4, and 8 progressive JPEGs at once to local
workerd (Wrangler 4.169, Node 26.14, Apple A18 Pro). Every request returned
matching features. Round-trip time grew in proportion to the count: 318,
574, 1,089, and 2,088 ms. The decode call is synchronous, so the requests
mostly ran one after another. Each instance still reported 43.9 MiB of
linear memory. The resident size of the whole workerd process, sampled from
outside every 5 ms, rose from 114 MiB to 118, 123, and 170 MiB at the
four-request and eight-request steps. That figure is coarse. It never
shrinks, it includes the runtime, and it is not the isolate limit that
Cloudflare enforces. It shows that overlapping instances add memory. It does
not give a safe concurrency number for production.

## Decision for #440

Date of this measurement: 2026-12-11.

The bounded zune build meets the bar in the issue. It checks encoded size,
width, height, and pixel count before it decodes pixels. It caps Wasm linear
memory at 48 MiB, and both runtimes refused to grow past the cap. It declines
grayscale and other formats it does not emit as 8-bit RGBA. A decline,
an oversized image, and a damaged body each leave the SHA-256 and report a
failed decode in both Node and workerd.

The jSquash packages do not meet the bar. Their PNG binary has no declared
memory maximum, and their JPEG binary declares 2 GiB. Neither exposes
decompression or progressive scan limits. Only the caller's own dimension
check stood before them. I did not evaluate other decoders. A pure
JavaScript decoder runs inside the isolate heap and cannot take a hard
memory cap from a separate Wasm instance.

Default Twitter ingest uses the bounded zune build in
`implementation/collection/image-decoder`. CI builds the Wasm with Rust 1.92.
Wrangler includes the compiled module in the API Worker bundle. Node loads
the same build from disk. Decode and feature extraction run synchronously
from the Wasm allocation through the last pixel read, so an isolate handles
one image at a time in that section. Ingest keeps one Wasm instance at module
scope and reuses its linear memory for every image, so a burst of images does
not leave a separate allocation per image waiting for garbage collection.
After any error in the decode path, including a Wasm trap, the code drops
that instance and the next image gets a fresh one. A trapped instance is
never reused. The instance keeps its largest allocation (up to 48 MiB) for
the life of the isolate. No test measures that retained size against the
128 MB isolate limit.

The fixed-point pHash remains stable across runtimes for the tested gradient
images. The floating-point algorithm produced different hashes for the same
gradient on Node and workerd. Decoded image corpora now store the fixed-point
hash with a `v2:` prefix. Pair extractors compare only values of the same
version. Older unprefixed hashes keep their original comparisons.

### Run the probe

Run the optional build with Rust 1.92, Node 26, and ImageMagick.
The runner generates synthetic images in memory. Use the repository's
Wrangler dependency for the Worker run. The probe uses the compatibility
date from the backend Worker template.

```bash
rustup toolchain install 1.92.0 --profile minimal --target wasm32-unknown-unknown
npm run build:image-decoder
cd bench/image-decoder
../../node_modules/.bin/tsx run.mjs
../../node_modules/.bin/wrangler dev --config wrangler.probe.toml --local --ip 127.0.0.1 --port 38227
```

In a second terminal, run the same fixtures against the local Worker.
The runner also decodes the feature fixtures in Node and checks that the
fixed-point hash and decoded bytes match.

```bash
./node_modules/.bin/tsx bench/image-decoder/run.mjs http://127.0.0.1:38227/
```

With the same local Worker running, run the photo comparison. It downloads
the pinned public fixtures and sends them only to the local Worker.

```bash
./node_modules/.bin/tsx bench/image-decoder/run-photos.mjs http://127.0.0.1:38227/
```

Run the feature cost probe against the same local Worker. It generates
the texture locally and makes no request to an external image service.

```bash
./node_modules/.bin/tsx bench/image-decoder/run-feature-cost.mjs http://127.0.0.1:38227/
```
