//! Generated app/tray icon: a green disc.

pub const SIZE: u32 = 32;

pub fn rgba() -> Vec<u8> {
    let c = SIZE as f32 / 2.0;
    let r = c - 1.5;
    let mut px = Vec::with_capacity((SIZE * SIZE * 4) as usize);
    for y in 0..SIZE {
        for x in 0..SIZE {
            let d = ((x as f32 + 0.5 - c).powi(2) + (y as f32 + 0.5 - c).powi(2)).sqrt();
            let alpha = (r + 0.5 - d).clamp(0.0, 1.0);
            px.extend_from_slice(&[0x3F, 0xB9, 0x50, (alpha * 255.0) as u8]);
        }
    }
    px
}
