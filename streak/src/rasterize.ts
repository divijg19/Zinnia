export async function rasterizeStreakSvg(svg: string): Promise<Buffer> {
	const { default: sharp } = await import("sharp");
	return sharp(Buffer.from(svg)).png().toBuffer();
}
