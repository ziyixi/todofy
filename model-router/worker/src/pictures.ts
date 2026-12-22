/**
 * The pictures of a request (GenerateRequest.pictures): which ones a model may be asked with, what they count at most,
 * and the request as a record keeps it. The Router never decodes them: they go to the provider as they came.
 */
import type { GenerateRequest } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import { routeFor, type CatalogRoute } from './catalog.ts';
import { invalid } from './errors.ts';

const PICTURES_MAX = 4;
const PICTURES_BASE64_MAX = 2 * 1024 * 1024;
/** What a file of each kind starts with, in base64. */
const STARTS: Readonly<Record<string, string>> = {
  'image/jpeg': '/9j/',
  'image/png': 'iVBORw0KGgo',
  'image/webp': 'UklGR',
};
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/**
 * The most input tokens one picture counts as, for each provider whose models are asked with pictures (both read on
 * 2026-12-22). OpenAI's detail `high` shrinks it to 2,500 patches of 32 pixels and counts 1.2 tokens each
 * (https://developers.openai.com/api/docs/guides/images-vision). Claude's models of the catalog shrink it to 4,784
 * patches of 28 pixels and count one each (https://platform.claude.com/docs/en/build-with-claude/vision).
 */
const PICTURE_TOKENS_MAX: Readonly<Partial<Record<CatalogRoute['provider'], number>>> = {
  openai: 3_000,
  anthropic: 4_784,
};

export function validatePictures(request: GenerateRequest): void {
  const { pictures } = request;
  if (pictures.length === 0) return;
  if (request.conversation) invalid('INVALID_MODEL_REQUEST', "A conversation's turn has no pictures.");
  if (PICTURE_TOKENS_MAX[routeFor(request.model).provider] === undefined)
    invalid('PARAMETER_UNSUPPORTED', 'Only a Claude or an OpenAI API model is asked with pictures.');
  const size = pictures.reduce((sum, picture) => sum + picture.dataBase64.length, 0);
  if (pictures.length > PICTURES_MAX || size > PICTURES_BASE64_MAX)
    invalid('INVALID_INPUT', `Send at most ${String(PICTURES_MAX)} pictures of 2 MiB of base64 together.`);
  for (const { mimeType, dataBase64 } of pictures) {
    const start = Object.hasOwn(STARTS, mimeType) ? STARTS[mimeType] : undefined;
    if (start === undefined || !dataBase64.startsWith(start) || dataBase64.length % 4 !== 0 || !BASE64.test(dataBase64))
      invalid('INVALID_INPUT', 'A picture is a JPEG, PNG or WebP file in base64, with its own kind.');
  }
}

export function pictureTokens(request: GenerateRequest): number {
  if (request.pictures.length === 0) return 0;
  return request.pictures.length * (PICTURE_TOKENS_MAX[routeFor(request.model).provider] ?? 0);
}

/** The request without its files: a record says that there were pictures and of which kind. */
export function withoutFiles(request: GenerateRequest): GenerateRequest {
  if (request.pictures.length === 0) return request;
  return { ...request, pictures: request.pictures.map((picture) => ({ ...picture, dataBase64: '' })) };
}
