/** Which pictures a request may carry, what they count, and what a record keeps of them. */
import { create } from '@ziyixi/proto/protobuf';
import { GenerateRequestSchema, type GenerateRequest } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { describe, expect, it } from 'vitest';
import { pictureTokens, validatePictures, withoutFiles } from '../src/pictures.ts';

const jpeg = { mimeType: 'image/jpeg', dataBase64: '/9j/AAAA' };
const png = { mimeType: 'image/png', dataBase64: 'iVBORw0KGgoAAAA=' };
const webp = { mimeType: 'image/webp', dataBase64: 'UklGRgAA' };
type Pictures = readonly { mimeType: string; dataBase64: string }[];

function request(pictures: Pictures, model = 'openai/gpt-6-luna', conversation = ''): GenerateRequest {
  return create(GenerateRequestSchema, { model, input: 'Synthetic', conversation, pictures: [...pictures] });
}
const refusal = (value: GenerateRequest): string => {
  try {
    validatePictures(value);
    return '';
  } catch (error) {
    return (error as { reason: string }).reason;
  }
};

describe('the pictures of a request', () => {
  it('are JPEG, PNG and WebP files, for a Claude or an OpenAI API model', () => {
    for (const model of ['openai/gpt-6-luna', 'claude-haiku-5-5', 'claude-sonnet-5-5'])
      expect(refusal(request([jpeg, png, webp], model)), model).toBe('');
    expect(refusal(request([], 'gemini-3.8-flash'))).toBe('');
    for (const model of ['gemini-3.8-flash', 'gpt-6.2-sol'])
      expect(refusal(request([jpeg], model)), model).toBe('PARAMETER_UNSUPPORTED');
    expect(refusal(request([jpeg], '', 'conversations/synthetic'))).toBe('INVALID_MODEL_REQUEST');
  });

  it.each([
    ['another kind', { mimeType: 'image/gif', dataBase64: 'R0lGODlh' }],
    ['a kind every object has', { mimeType: 'constructor', dataBase64: '/9j/AAAA' }],
    ['a file of another kind than it says', { mimeType: 'image/png', dataBase64: jpeg.dataBase64 }],
    ['an address', { mimeType: 'image/jpeg', dataBase64: 'https://example.com/a.jpg' }],
    ['a cut file', { mimeType: 'image/jpeg', dataBase64: '/9j/AAA' }],
    ['other letters', { mimeType: 'image/jpeg', dataBase64: '/9j/AA",' }],
    ['nothing', { mimeType: 'image/jpeg', dataBase64: '' }],
  ])('are not %s', (_name, picture) => {
    expect(refusal(request([picture]))).toBe('INVALID_INPUT');
  });

  it('are four at most, and 2 MiB together', () => {
    expect(refusal(request([jpeg, jpeg, jpeg, jpeg]))).toBe('');
    expect(refusal(request([jpeg, jpeg, jpeg, jpeg, jpeg]))).toBe('INVALID_INPUT');
    const half = { mimeType: 'image/jpeg', dataBase64: `/9j/${'A'.repeat(1024 * 1024 - 4)}` };
    expect(refusal(request([half, half]))).toBe('');
    expect(refusal(request([half, half, jpeg]))).toBe('INVALID_INPUT');
  });

  it('count at their most, and leave a record without their files', () => {
    const asked = request([jpeg, png]);
    expect(pictureTokens(asked)).toBe(6000);
    expect(pictureTokens(request([jpeg, png], 'claude-haiku-5-5'))).toBe(9568);
    expect(pictureTokens(request([], 'gemini-3.8-flash'))).toBe(0);
    expect(withoutFiles(asked).pictures.map(({ mimeType, dataBase64 }) => [mimeType, dataBase64])).toEqual([
      ['image/jpeg', ''],
      ['image/png', ''],
    ]);
    expect(asked.pictures[0]?.dataBase64).toBe(jpeg.dataBase64);
  });
});
