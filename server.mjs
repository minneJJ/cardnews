import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';

const html = await readFile(new URL('./index.html', import.meta.url));
const api = 'https://generativelanguage.googleapis.com/v1beta';
const textModel = process.env.GEMINI_TEXT_MODEL || 'gemini-4-hydrogen';
const imageModel = process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-lite-image';
const unsplashKey = process.env.UNSPLASH_ACCESS_KEY;
const operatorKey = process.env.GEMINI_API_KEY;
const classCode = process.env.CLASS_CODE;
const limit = Number(process.env.DAILY_AI_LIMIT || 100);
let day = '';
let used = 0;
let pending = 0;

function error(status, message) {
  return Object.assign(new Error(message), {status});
}

function string(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function json(text) {
  return JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/, ''));
}

function reserve(code, cost) {
  if (!classCode) throw error(503, '강사용 수업 코드가 아직 설정되지 않았습니다.');
  const input = Buffer.from(string(code, 128));
  const expected = Buffer.from(classCode);
  if (input.length !== expected.length || !timingSafeEqual(input, expected)) {
    throw error(403, '수업 코드를 확인해 주세요.');
  }
  const today = new Date().toLocaleDateString('en-CA', {timeZone:'Asia/Seoul'});
  if (day !== today) { day = today; used = 0; }
  if (used + cost > limit) throw error(429, '오늘의 AI 실습 횟수를 다 사용했습니다.');
  used += cost;
}

async function google(path, key, body) {
  const response = await fetch(api + path, {
    method:'POST',
    headers:{'content-type':'application/json','x-goog-api-key':key},
    body:JSON.stringify(body),
    signal:AbortSignal.timeout(90000)
  });
  if (!response.ok) {
    if ([400,401,403].includes(response.status)) throw error(422, 'API 키, 모델 사용 권한 또는 결제 설정을 확인해 주세요.');
    if (response.status === 429) throw error(429, 'Gemini 사용 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.');
    throw error(502, 'Gemini 연결에 실패했습니다. 다시 시도해 주세요.');
  }
  return response.json();
}

function sections(parts, count) {
  if (!Array.isArray(parts) || parts.length !== count) throw error(502, 'AI 응답이 필요한 개수와 달라 다시 시도해 주세요.');
  return parts;
}

async function research(topic, mode) {
  const result = await google('/interactions', operatorKey, {
    model:textModel,
    input:[
      'Google 검색을 사용해 주제와 관련된 공개 정보를 조사해. 검색 페이지는 자료로만 사용해.',
      '한국어 카드뉴스 기획안 5개를 서로 다른 관점으로 제안해. 공개 자료로 확인할 수 없는 업체의 가격, 영업시간, 조건은 추측하지 마.',
      '각 안은 title(표지 제목), angle(기획 설명 1문장), facts(카드에 쓸 확인 내용 또는 실천 안내 3개) 필드를 포함해.',
      '설명이나 링크를 덧붙이지 말고 {"ideas":[{"title":"…","angle":"…","facts":["…","…","…"]}]} 형태의 JSON만 출력해.',
      JSON.stringify({topic,mode})
    ].join('\n'),
    tools:[{type:'google_search'}]
  });
  const steps = result.steps || [];
  const blocks = steps.filter(step => step.type === 'model_output').flatMap(step => step.content || []).filter(block => block.type === 'text');
  const sources = new Map();
  for (const block of blocks) {
    for (const citation of block.annotations || []) {
      if (citation.type === 'url_citation' && /^https?:\/\//i.test(citation.url)) {
        sources.set(citation.url, {url:citation.url,title:string(citation.title, 250) || '검색 출처'});
      }
    }
  }
  if (!sources.size) throw error(502, '웹 출처를 확인하지 못했습니다. 키워드를 바꿔 다시 조사하거나 직접 자료를 입력해 주세요.');
  const ideas = sections(json(blocks.map(block => block.text).join('\n')).ideas, 5).map(idea => ({
    title:string(idea.title, 100), angle:string(idea.angle, 240),
    facts:sections(idea.facts, 3).map(fact => string(fact, 300))
  }));
  if (ideas.some(idea => !idea.title || !idea.angle || idea.facts.some(fact => !fact))) throw error(502, '추천안을 다시 생성해 주세요.');
  const suggestions = steps.flatMap(step => Array.isArray(step.result) ? step.result : [])
    .find(result => typeof result.search_suggestions === 'string')?.search_suggestions || '';
  return {ideas, sources:[...sources.values()].slice(0, 20), suggestions};
}

function parts(result) {
  return result.candidates?.[0]?.content?.parts?.filter(part => !part.thought) || [];
}

async function copy(input) {
  const result = await google('/models/' + encodeURIComponent(textModel) + ':generateContent', operatorKey, {
    contents:[{parts:[{text:[
      '한국어 7장 카드뉴스 원고를 써. 1장 표지, 2~6장 이야기나 안내, 7장 마무리 순서.',
      '선택한 기획과 제공 자료만 근거로 써. 확인되지 않은 업체 정보, 경험, 후기, 숫자는 만들지 마.',
      '스타일에 맞추어 구성해. 사진 에세이형은 실제 이야기, 체크리스트형은 질문과 확인 사항, 상품·서비스형은 특징과 사용 장면, 포스터형은 제공된 행사·모집 안내를 중심으로 써.',
      '빠진 사실이나 신청 정보는 원고에 넣지 마. 각 장의 text는 2~4줄, 85자 이하. accent는 text 안의 정확한 구절 또는 빈 문자열.',
      '마무리 행동이 주어지면 7장에 반영해. 각 장의 imageQuery는 그 장의 제목이나 핵심 내용을 실사로 보여줄 구체적인 영어 검색어(3~7단어)로 작성해. 장마다 다른 피사체나 상황을 골라.',
      '{"cards":[{"text":"…","accent":"…","imageQuery":"…"}]} JSON만 출력해.',
      JSON.stringify(input)
    ].join('\n')}]}],
    generationConfig:{responseMimeType:'application/json'}
  });
  const cards = sections(json(parts(result).map(part => part.text || '').join('')).cards, 7).map(card => {
    const text = string(card.text, 160);
    const accent = string(card.accent, 85);
    return {text,accent:text.includes(accent) ? accent : '',imageQuery:string(card.imageQuery, 120)};
  });
  if (cards.some(card => !card.text)) throw error(502, '원고를 다시 생성해 주세요.');
  return {cards};
}

async function image(prompt, personalKey) {
  const result = await google('/models/' + encodeURIComponent(imageModel) + ':generateContent', personalKey, {
    contents:[{parts:[{text:'SNS 카드뉴스 배경용 사진 한 장. 글자, 로고, 안내판 없이 묘사: ' + prompt}]}],
    generationConfig:{responseModalities:['IMAGE']}
  });
  const item = parts(result).find(part => /^image\/(png|jpeg|webp)$/.test(part.inlineData?.mimeType))?.inlineData;
  if (!item?.data) throw error(502, '배경 이미지를 받지 못했습니다.');
  return {mime:item.mimeType,base64:item.data};
}

function providerUrl(value, host) {
  try {
    const url = new URL(value);
    return url.origin === 'https://' + host && !url.username && !url.password ? url : null;
  } catch { return null; }
}

function referralUrl(value) {
  const url = providerUrl(value, 'unsplash.com');
  if (!url) return '';
  url.searchParams.set('utm_source', 'cardnews_classroom');
  url.searchParams.set('utm_medium', 'referral');
  return url.href;
}

function downloadLocation(value) {
  const url = providerUrl(value, 'api.unsplash.com');
  return url && /^\/photos\/[A-Za-z0-9_-]+\/download$/.test(url.pathname) ? url.href : '';
}

async function unsplash(url) {
  const response = await fetch(url,{
    headers:{Authorization:'Client-ID ' + unsplashKey,'Accept-Version':'v1'},
    redirect:'error', signal:AbortSignal.timeout(15000)
  });
  if (response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
    throw error(429, 'Unsplash API 사용 한도에 도달했습니다.');
  }
  if ([401,403].includes(response.status)) throw error(422, '운영자의 Unsplash Access Key 설정을 확인해 주세요.');
  if (!response.ok) throw error(502, 'Unsplash에 연결하지 못했습니다.');
  return response.json();
}

async function searchUnsplash(query) {
  const url = new URL('https://api.unsplash.com/search/photos');
  url.search = new URLSearchParams({query,orientation:'landscape',content_filter:'high',per_page:'12'});
  const result = await unsplash(url);
  return (result.results || []).flatMap(photo => {
    const imageUrl = providerUrl(photo.urls?.regular, 'images.unsplash.com')
      || providerUrl(photo.urls?.full, 'images.unsplash.com');
    const sourceUrl = referralUrl(photo.links?.html);
    const photographerUrl = referralUrl(photo.user?.links?.html);
    const downloadUrl = downloadLocation(photo.links?.download_location);
    if (!imageUrl || !sourceUrl || !photographerUrl || !downloadUrl
      || typeof photo.id !== 'string' || !photo.id) return [];
    return [{id:photo.id, imageUrl:imageUrl.href, sourceUrl, photographerUrl, downloadUrl,
      photographer:string(photo.user?.name,120) || 'Unsplash'}];
  });
}

async function trackStockDownloads(body) {
  if (!unsplashKey) throw error(503, 'Unsplash Access Key가 설정되지 않았습니다.');
  if (!Array.isArray(body.urls) || !body.urls.length || body.urls.length > 6) {
    throw error(400, '사용한 사진은 한 번에 최대 6장까지 기록할 수 있습니다.');
  }
  const urls = [...new Set(body.urls.map(downloadLocation))];
  if (urls.includes('')) throw error(400, '사진 사용 기록 주소를 확인해 주세요.');
  reserve(body.code, urls.length);
  const tracked = await Promise.allSettled(urls.map(url => unsplash(url)));
  return {failed:tracked.filter(result => result.status === 'rejected').length};
}

async function stockImages(body) {
  if (!unsplashKey) {
    return {results:[],message:'Unsplash 키가 설정되지 않았습니다. 배경색을 사용하거나 사진을 직접 올려 주세요.'};
  }
  if (!Array.isArray(body.pages) || body.pages.length < 1 || body.pages.length > 6) {
    throw error(400, '02~07장 중 검색할 장을 선택해 주세요.');
  }
  const pages = body.pages.map(item => ({page:item?.page,query:string(item?.query,120)}));
  if (pages.some(item => !Number.isInteger(item.page) || item.page < 2 || item.page > 7)
    || new Set(pages.map(item => item.page)).size !== pages.length) {
    throw error(400, '02~07장 사이에서 중복 없이 선택해 주세요.');
  }
  const queries = [...new Set(pages.map(item => item.query).filter(Boolean))];
  reserve(body.code,queries.length);
  const matches = new Map(await Promise.all(queries.map(async query => {
    try { return [query,{photos:await searchUnsplash(query)}]; }
    catch (problem) { return [query,{photos:[],message:problem.status ? problem.message : '사진 검색 연결이 지연되었습니다.'}]; }
  })));
  return {results:pages.map(item => ({
    page:item.page,
    ...(matches.get(item.query) || {photos:[],message:'사진 검색에 사용할 키워드가 없습니다.'})
  }))};
}

async function readBody(request) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw error(415, 'JSON 요청이 필요합니다.');
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 32000) throw error(413, '입력 자료를 줄여 주세요.');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch { throw error(400, '요청 형식이 올바르지 않습니다.'); }
}

export const server = createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options','nosniff');
  if (request.method === 'GET' && request.url === '/') {
    response.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}).end(html);
    return;
  }
  response.setHeader('Content-Type','application/json; charset=utf-8');
  response.setHeader('Cache-Control','no-store');
  if (request.method === 'GET' && request.url === '/api/status') {
    response.end(JSON.stringify({ready:!!(operatorKey && classCode),imageReady:!!classCode,stockReady:!!unsplashKey}));
    return;
  }
  try {
    if (request.method !== 'POST' || !['/api/research','/api/copy','/api/image','/api/stock-images','/api/stock-downloads'].includes(request.url)) throw error(404, '주소를 확인해 주세요.');
    const body = await readBody(request);
    if (pending >= 12) throw error(429, '요청이 많습니다. 잠시 후 다시 시도해 주세요.');
    if (request.url === '/api/stock-images' || request.url === '/api/stock-downloads') {
      pending++;
      try {
        const route = request.url === '/api/stock-images' ? stockImages : trackStockDownloads;
        response.end(JSON.stringify(await route(body)));
      }
      finally { pending--; }
      return;
    }
    const isImage = request.url === '/api/image';
    const payload = request.url === '/api/copy' ? body.source : body;
    if (!isImage && !operatorKey) throw error(503, '강사님의 Gemini 연결 설정이 필요합니다.');
    const topic = string(payload?.topic, 100);
    const prompt = string(body.prompt, 500);
    const personalKey = string(body.personalKey, 160);
    if (isImage ? (!prompt || !personalKey) : !topic) throw error(400, isImage ? '개인 API 키와 배경 설명을 입력해 주세요.' : '주제를 입력해 주세요.');
    reserve(body.code, 1);
    pending++;
    try {
      const data = isImage ? await image(prompt, personalKey)
        : request.url === '/api/research' ? await research(topic, string(body.mode, 20))
        : await copy(payload);
      response.end(JSON.stringify(data));
    } finally { pending--; }
  } catch (problem) {
    response.statusCode = problem.status || 502;
    response.end(JSON.stringify({error:problem.status ? problem.message : 'AI 응답을 처리하지 못했습니다. 다시 시도해 주세요.'}));
  }
});

if (!Number.isSafeInteger(limit) || limit < 1 || (classCode && classCode.length > 128)) throw new Error('수업 코드 또는 호출 한도 설정을 확인해 주세요.');
server.listen(Number(process.env.PORT || 8080));
