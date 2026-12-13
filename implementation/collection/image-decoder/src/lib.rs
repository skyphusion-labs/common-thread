use std::cell::RefCell;
use zune_core::{bytestream::ZCursor, colorspace::ColorSpace, options::DecoderOptions};

const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_PIXELS: usize = 4_000_000;
const MAX_DIMENSION: usize = 8192;

thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn input_buffer(len: usize) -> usize {
    if len == 0 || len > MAX_BYTES {
        return 0;
    }
    INPUT.with_borrow_mut(|input| {
        input.resize(len, 0);
        input.as_mut_ptr() as usize
    })
}

// A zero result rejects the input. Success leaves the decoded bytes in OUTPUT.
#[unsafe(no_mangle)]
pub extern "C" fn decode() -> usize {
    OUTPUT.with_borrow_mut(|output| output.clear());
    let pixels = INPUT.with_borrow(|input| decode_image(input));
    let Some(pixels) = pixels else {
        return 0;
    };
    OUTPUT.with_borrow_mut(|output| {
        *output = pixels;
        output.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn output_buffer() -> usize {
    OUTPUT.with_borrow(|output| output.as_ptr() as usize)
}

fn accepted_pixels(dimensions: (usize, usize)) -> Option<usize> {
    let pixels = dimensions.0.checked_mul(dimensions.1)?;
    (pixels != 0 && pixels <= MAX_PIXELS).then_some(pixels)
}

fn decode_image(input: &[u8]) -> Option<Vec<u8>> {
    let options = DecoderOptions::new_safe()
        .set_use_unsafe(false)
        .set_strict_mode(true)
        .set_max_width(MAX_DIMENSION)
        .set_max_height(MAX_DIMENSION);
    if input.starts_with(b"\x89PNG\r\n\x1a\n") {
        let mut decoder = zune_png::PngDecoder::new_with_options(
            ZCursor::new(input),
            options
                .png_set_add_alpha_channel(true)
                .png_set_strip_to_8bit(true)
                .png_set_confirm_crc(true)
                .inflate_set_confirm_adler(true)
                .inflate_set_limit(MAX_PIXELS * 8 + MAX_DIMENSION)
                .png_set_decode_animated(false),
        );
        decoder.decode_headers().ok()?;
        let pixels = accepted_pixels(decoder.dimensions()?)?;
        if decoder.is_animated() || decoder.output_buffer_size()? != pixels * 4 {
            return None;
        }
        let output = decoder.decode_raw().ok()?;
        (output.len() == pixels * 4).then_some(output)
    } else if input.starts_with(b"\xff\xd8") {
        let mut decoder = zune_jpeg::JpegDecoder::new_with_options(
            ZCursor::new(input),
            options
                .jpeg_set_max_scans(32)
                .jpeg_set_out_colorspace(ColorSpace::RGBA),
        );
        decoder.decode_headers().ok()?;
        let pixels = accepted_pixels(decoder.dimensions()?)?;
        if decoder.output_buffer_size()? != pixels * 4 {
            return None;
        }
        let output = decoder.decode().ok()?;
        (output.len() == pixels * 4).then_some(output)
    } else {
        None
    }
}
