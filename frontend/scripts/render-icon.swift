// Renders the app icons in assets/icon/ from their SVG sources, keeping transparency (Quick Look's
// renderer fills it white). macOS only, with AppKit. Run from frontend/:
//
//   swift scripts/render-icon.swift
import AppKit

/// Draws `svg` on a transparent square of `size` pixels, with the soft shadow macOS icons cast when `shadow`.
func render(_ svg: String, _ png: String, size: Int, shadow: Bool = false) throws {
    guard let image = NSImage(contentsOf: URL(fileURLWithPath: svg)) else { fatalError("cannot read \(svg)") }
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8,
                               samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                               bytesPerRow: 0, bitsPerPixel: 0)!
    rep.size = NSSize(width: size, height: size)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    NSColor.clear.set()
    NSRect(x: 0, y: 0, width: size, height: size).fill()
    if shadow {
        let cast = NSShadow()
        cast.shadowColor = NSColor.black.withAlphaComponent(0.32)
        cast.shadowOffset = NSSize(width: 0, height: -CGFloat(size) * 0.012)
        cast.shadowBlurRadius = CGFloat(size) * 0.024
        cast.set()
    }
    image.draw(in: NSRect(x: 0, y: 0, width: size, height: size))
    NSGraphicsContext.restoreGraphicsState()
    try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: png))
}

// macOS draws its icon inset on a transparent canvas; Windows, Linux and the web fill it; Android
// masks an adaptive icon's layers to its own shape (nsh.json "icon").
try render("assets/icon/macos.svg", "assets/icon/macos.png", size: 1024, shadow: true)
try render("assets/icon/full.svg", "assets/icon/full.png", size: 1024)
try render("assets/icon/android-foreground.svg", "assets/icon/android-foreground.png", size: 432)
try render("assets/icon/android-monochrome.svg", "assets/icon/android-monochrome.png", size: 432)
