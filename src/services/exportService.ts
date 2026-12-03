import {
  AlignmentType,
  BorderStyle,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  TextRun,
} from 'docx';

export type ExportScope =
  | 'original'
  | 'corrected'
  | 'formatted'
  | 'scene_wise'
  | 'complete';

export interface ExportSceneInput {
  sceneNumber: number;
  title: string;
  location?: string;
  timeOfDay?: string;
  originalDialogue: string;
  voiceOver: string;
  visualSuggestion: string;
  onScreenText: string;
  sceneDescription: string;
  platformNotes: string;
  durationEstimateSeconds: number;
}

export interface ExportPayload {
  projectTitle: string;
  platformFormat: string;
  detectedLanguage: string;
  originalText: string;
  finalText: string;
  formattedText?: string;
  scriptFormatType?: string;
  scenes: ExportSceneInput[];
  scope: ExportScope;
}

const PLATFORM_LABELS: Record<string, string> = {
  instagram_reels: 'Instagram Reels',
  youtube_video: 'YouTube Video',
  youtube_shorts: 'YouTube Shorts',
  facebook_video: 'Facebook Video',
  educational_video: 'Educational Video',
  promotional_video: 'Promotional Video',
};

const FORMAT_TYPE_LABELS: Record<string, string> = {
  narration: 'Clean Paragraph Narration',
  dialogue: 'Dialogue Script',
  video_script: 'Video Production Script',
  educational: 'Educational Script',
  promotional: 'Promotional Script',
};

const FONT_FAMILY = 'Noto Sans Malayalam';

export function buildTxtExport(data: ExportPayload): string {
  const lines: string[] = [];
  const platformLabel = PLATFORM_LABELS[data.platformFormat] || data.platformFormat;
  const formatLabel =
    (data.scriptFormatType && FORMAT_TYPE_LABELS[data.scriptFormatType]) ||
    'Clean Paragraph Narration';

  lines.push(data.projectTitle);
  lines.push('='.repeat(Math.min(60, Math.max(20, data.projectTitle.length))));
  lines.push(`Platform: ${platformLabel}`);
  lines.push(`Language: ${data.detectedLanguage}`);
  lines.push(`Script Style: ${formatLabel}`);
  lines.push(`Exported: ${new Date().toLocaleString('en-IN')}`);
  lines.push('');

  if (data.scope === 'original' || data.scope === 'complete') {
    lines.push('--- ORIGINAL TRANSCRIPT ---');
    lines.push('');
    lines.push(data.originalText || '(No transcript available)');
    lines.push('');
  }

  if (data.scope === 'corrected' || data.scope === 'complete') {
    lines.push('--- CORRECTED TEXT ---');
    lines.push('');
    lines.push(data.finalText || data.originalText || '(No script available)');
    lines.push('');
  }

  if (data.scope === 'formatted' || data.scope === 'complete') {
    lines.push('--- PROFESSIONALLY FORMATTED SCRIPT ---');
    lines.push('');
    lines.push(
      data.formattedText ||
        data.finalText ||
        data.originalText ||
        '(No formatted script available)'
    );
    lines.push('');
  }

  if (data.scope === 'scene_wise' || data.scope === 'complete') {
    lines.push('--- SCENE BREAKDOWN ---');
    lines.push('');
    if (data.scenes.length === 0) {
      lines.push('(No scenes generated yet)');
    } else {
      for (const scene of data.scenes) {
        const metaParts = [scene.location?.trim(), scene.timeOfDay?.trim()].filter(
          Boolean
        );
        const metaSuffix = metaParts.length > 0 ? ` | ${metaParts.join(' · ')}` : '';
        lines.push(
          `SCENE ${scene.sceneNumber}: ${scene.title} (~${scene.durationEstimateSeconds}s)${metaSuffix}`
        );
        lines.push(`Dialogue / Narration:\n${scene.originalDialogue}`);
        if (data.scope === 'complete') {
          if (scene.voiceOver) lines.push(`Voice-Over Cue: ${scene.voiceOver}`);
          if (scene.visualSuggestion) lines.push(`Visual Suggestion: ${scene.visualSuggestion}`);
          if (scene.onScreenText) lines.push(`On-Screen Text: ${scene.onScreenText}`);
          if (scene.sceneDescription) lines.push(`Scene Description: ${scene.sceneDescription}`);
          if (scene.platformNotes) lines.push(`Platform Notes: ${scene.platformNotes}`);
        }
        lines.push('');
      }
    }
  }

  // Prefix UTF-8 BOM for clean Malayalam Unicode handling across editors
  return '\uFEFF' + lines.join('\n');
}

function makeParagraphsFromText(text: string): Paragraph[] {
  const blocks = (text || '').split(/\n+/);
  return blocks
    .filter((b) => b.trim().length > 0)
    .map((block) => {
      const isIndentedDialogue = /^\s{2,}/.test(block);
      return new Paragraph({
        indent: isIndentedDialogue ? { left: 480 } : undefined,
        spacing: { after: 140, line: 300 },
        children: [
          new TextRun({
            text: block.trim(),
            font: FONT_FAMILY,
            size: 22, // 11pt
          }),
        ],
      });
    });
}

export async function buildDocxExport(data: ExportPayload): Promise<Buffer> {
  const platformLabel = PLATFORM_LABELS[data.platformFormat] || data.platformFormat;
  const formatLabel =
    (data.scriptFormatType && FORMAT_TYPE_LABELS[data.scriptFormatType]) ||
    'Clean Paragraph Narration';
  const children: Paragraph[] = [];

  children.push(
    new Paragraph({
      heading: HeadingLevel.TITLE,
      spacing: { after: 120 },
      children: [
        new TextRun({
          text: data.projectTitle,
          font: FONT_FAMILY,
          bold: true,
          size: 40,
        }),
      ],
    })
  );

  children.push(
    new Paragraph({
      spacing: { after: 280 },
      children: [
        new TextRun({
          text: `Format: ${platformLabel}  |  Style: ${formatLabel}  |  Language: ${data.detectedLanguage}  |  VoiceScript Studio`,
          font: FONT_FAMILY,
          size: 18,
          color: '64748B',
        }),
      ],
    })
  );

  if (data.scope === 'original' || data.scope === 'complete') {
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        spacing: { before: 200, after: 120 },
        children: [
          new TextRun({
            text: 'Original Transcript',
            font: FONT_FAMILY,
            bold: true,
            size: 28,
          }),
        ],
      })
    );
    children.push(
      ...makeParagraphsFromText(data.originalText || 'No transcript available.')
    );
  }

  if (data.scope === 'corrected' || data.scope === 'complete') {
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        spacing: { before: 240, after: 120 },
        children: [
          new TextRun({
            text: 'Corrected Text',
            font: FONT_FAMILY,
            bold: true,
            size: 28,
          }),
        ],
      })
    );
    children.push(
      ...makeParagraphsFromText(
        data.finalText || data.originalText || 'No script available.'
      )
    );
  }

  if (data.scope === 'formatted' || data.scope === 'complete') {
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        spacing: { before: 240, after: 120 },
        children: [
          new TextRun({
            text: 'Professionally Formatted Script',
            font: FONT_FAMILY,
            bold: true,
            size: 28,
          }),
        ],
      })
    );
    children.push(
      ...makeParagraphsFromText(
        data.formattedText ||
          data.finalText ||
          data.originalText ||
          'No formatted script available.'
      )
    );
  }

  if (data.scope === 'scene_wise' || data.scope === 'complete') {
    children.push(
      new Paragraph({
        heading: HeadingLevel.HEADING_1,
        spacing: { before: 240, after: 160 },
        children: [
          new TextRun({
            text: 'Scene Breakdown',
            font: FONT_FAMILY,
            bold: true,
            size: 28,
          }),
        ],
      })
    );

    if (data.scenes.length === 0) {
      children.push(...makeParagraphsFromText('No scenes have been organized yet.'));
    } else {
      for (const scene of data.scenes) {
        const metaParts = [scene.location?.trim(), scene.timeOfDay?.trim()].filter(
          Boolean
        );
        const metaSuffix = metaParts.length > 0 ? ` — ${metaParts.join(' · ')}` : '';
        children.push(
          new Paragraph({
            heading: HeadingLevel.HEADING_2,
            spacing: { before: 200, after: 80 },
            border: {
              bottom: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
            },
            children: [
              new TextRun({
                text: `Scene ${scene.sceneNumber}: ${scene.title} (~${scene.durationEstimateSeconds}s)${metaSuffix}`,
                font: FONT_FAMILY,
                bold: true,
                size: 24,
              }),
            ],
          })
        );

        children.push(
          new Paragraph({
            spacing: { before: 80, after: 60 },
            children: [
              new TextRun({
                text: 'Dialogue / Narration',
                font: FONT_FAMILY,
                bold: true,
                size: 20,
                color: '334155',
              }),
            ],
          })
        );
        children.push(...makeParagraphsFromText(scene.originalDialogue));

        if (data.scope === 'complete') {
          const details: Array<[string, string]> = [
            ['Location', scene.location || ''],
            ['Time of Day', scene.timeOfDay || ''],
            ['Voice-Over Cue', scene.voiceOver],
            ['Visual Suggestion', scene.visualSuggestion],
            ['On-Screen Text', scene.onScreenText],
            ['Scene Description', scene.sceneDescription],
            ['Platform Notes', scene.platformNotes],
          ];
          for (const [label, value] of details) {
            if (!value) continue;
            children.push(
              new Paragraph({
                spacing: { after: 60 },
                children: [
                  new TextRun({
                    text: `${label}: `,
                    font: FONT_FAMILY,
                    bold: true,
                    size: 20,
                    color: '475569',
                  }),
                  new TextRun({
                    text: value,
                    font: FONT_FAMILY,
                    size: 20,
                  }),
                ],
              })
            );
          }
        }
      }
    }
  }

  children.push(
    new Paragraph({
      alignment: AlignmentType.RIGHT,
      spacing: { before: 320 },
      children: [
        new TextRun({
          text: 'Generated by VoiceScript Studio',
          font: FONT_FAMILY,
          size: 16,
          color: '94A3B8',
        }),
      ],
    })
  );

  const doc = new Document({
    sections: [
      {
        properties: {},
        children,
      },
    ],
  });

  return await Packer.toBuffer(doc);
}
