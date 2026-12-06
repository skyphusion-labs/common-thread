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
[zune decoder options](https://docs.rs/zune-core/0.5.3/zune_core/options/struct.DecoderOptions.html)

Measure peak memory and CPU with concurrent decodes in workerd and Node.
Include normal PNG and JPEG, progressive JPEG, malformed image data after a
valid header, and inputs near the byte and pixel limits. Route a rejected
decode through ingest and verify that SHA-256 and the coverage status remain
available, as required by the collection behavior in paper section 4.5.1.
