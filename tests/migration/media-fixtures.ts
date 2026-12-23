/** Synthetic legacy media for the conversion tests (no committed binaries). */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function hasCommand(command: string): boolean {
  try {
    execFileSync(command, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * A 64x48 MPEG-1 program stream with sound and a title tag, one second long by
 * default. `extra` adds output options (B-frames, a start offset).
 */
export function generateMpeg(
  options: {
    seconds?: number;
    size?: string;
    extra?: string[];
    /** A disc format preset, which sets codecs, sizes and sector muxing. */
    target?: 'pal-vcd' | 'ntsc-vcd' | 'pal-svcd' | 'pal-dvd';
  } = {}
): Buffer {
  const { seconds = 1, size = '64x48', extra = [], target } = options;
  const out = join(mkdtempSync(join(tmpdir(), 'mpeg-fixture-')), 'clip.mpg');
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=' + size + ':rate=25:duration=' + seconds,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=' + seconds,
      '-metadata',
      'title=SECRET-TAG',
      ...(target
        ? ['-target', target, ...extra]
        : ['-c:v', 'mpeg1video', '-c:a', 'mp2', ...extra, '-f', 'mpeg']),
      out,
    ],
    { stdio: 'ignore' }
  );
  return readFileSync(out);
}

/** 20x10 drawing: opaque left half, transparent right half. */
export const SMALL_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10"><rect width="10" height="10" fill="#ff0000"/></svg>';

/** What Inkscape writes: editor namespaces, RDF metadata, font styles. */
export const INKSCAPE_SVG = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<!-- Created with Inkscape (http://www.inkscape.org/) -->
<svg
   width="210mm"
   height="105mm"
   viewBox="0 0 210 105"
   version="1.1"
   id="svg5"
   inkscape:version="1.2.2 (b0a8486541, 2022-12-01)"
   sodipodi:docname="river.svg"
   inkscape:export-filename="C:\\Users\\someone\\river.png"
   xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape"
   xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"
   xmlns:xlink="http://www.w3.org/1999/xlink"
   xmlns="http://www.w3.org/2000/svg"
   xmlns:svg="http://www.w3.org/2000/svg"
   xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
   xmlns:cc="http://creativecommons.org/ns#"
   xmlns:dc="http://purl.org/dc/elements/1.1/">
  <sodipodi:namedview id="namedview7" pagecolor="#ffffff" inkscape:zoom="0.7" />
  <defs id="defs2">
    <linearGradient inkscape:collect="always" id="linearGradient1">
      <stop style="stop-color:#000000;stop-opacity:1;" offset="0" id="stop1" />
    </linearGradient>
    <style id="style1">/* editor comment */ .a { fill: url("#linearGradient1"); }</style>
  </defs>
  <metadata id="metadata5">
    <rdf:RDF>
      <cc:Work rdf:about="">
        <dc:format>image/svg+xml</dc:format>
        <dc:type rdf:resource="http://purl.org/dc/dcmitype/StillImage" />
        <cc:license rdf:resource="http://creativecommons.org/licenses/by/4.0/" />
      </cc:Work>
    </rdf:RDF>
  </metadata>
  <g inkscape:label="Layer 1" inkscape:groupmode="layer" id="layer1">
    <a xlink:href="https://example.org/river" id="a1">
      <rect style="fill:#ff0000;stroke:none" id="rect1" width="105" height="105" x="0" y="0" />
    </a>
    <text xml:space="preserve"
       style="font-size:8px;font-family:sans-serif;-inkscape-font-specification:'sans-serif, Normal';fill:#000000"
       x="10" y="50" id="text1"><tspan sodipodi:role="line" id="tspan1">R&#237;o &amp; selva</tspan></text>
  </g>
</svg>
`;

/** What Illustrator writes with editing data: entities and a foreignObject. */
export const ILLUSTRATOR_SVG = `<?xml version="1.0" encoding="utf-8"?>
<!-- Generator: Adobe Illustrator 16.0.0, SVG Export Plug-In . SVG Version: 6.00 Build 0)  -->
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [
	<!ENTITY ns_extend "http://ns.adobe.com/Extensibility/1.0/">
	<!ENTITY ns_ai "http://ns.adobe.com/AdobeIllustrator/10.0/">
	<!ENTITY ns_graphs "http://ns.adobe.com/Graphs/1.0/">
	<!ENTITY ns_svg "http://www.w3.org/2000/svg">
	<!ENTITY ns_xlink "http://www.w3.org/1999/xlink">
]>
<svg version="1.1" id="Layer_1" xmlns:x="&ns_extend;" xmlns:i="&ns_ai;" xmlns:graph="&ns_graphs;"
	 xmlns="&ns_svg;" xmlns:xlink="&ns_xlink;" x="0px" y="0px" width="200px" height="100px"
	 viewBox="0 0 200 100" enable-background="new 0 0 200 100" xml:space="preserve">
<switch>
	<foreignObject requiredExtensions="&ns_ai;" x="0" y="0" width="1" height="1">
		<i:pgfRef  xlink:href="#adobe_illustrator_pgf">
		</i:pgfRef>
	</foreignObject>
	<g i:extraneous="self">
		<style type="text/css">
<![CDATA[
	.st0{fill:#FF0000;}
]]>
		</style>
		<rect class="st0" width="100" height="100"/>
	</g>
</switch>
<i:pgf  id="adobe_illustrator_pgf">
	<![CDATA[
	eJzsfWl34kiy6Pf5Ff3hnXt6zmkXuQrJXT3XR9y0YCxbGkngpWdOH4yFzW0MPkB1dd9f/yIy
	]]>
</i:pgf>
</svg>
`;
