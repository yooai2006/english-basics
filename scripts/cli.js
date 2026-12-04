import {
  contentTypes,
  exportContent,
  findItemsById,
  hashItem,
  loadAllContent,
  validateAllContent,
} from './content.js';

function formatCounts(counts) {
  return Object.entries(counts).map(([status, count]) => status + ' ' + count + '개').join(' · ');
}

async function main([command, id, ...extra]) {
  if (extra.length || !['check', 'hash', 'export'].includes(command) || (command === 'hash' ? !id : id !== undefined)) {
    console.error('사용법은 npm run check, npm run hash -- <항목 ID>, npm run export입니다.');
    return 1;
  }

  const root = process.cwd();
  const { lessonFiles, privateData } = await loadAllContent(root, process.env);

  if (command === 'hash') {
    const matches = findItemsById(lessonFiles, privateData, id);
    if (matches.length !== 1) {
      console.error(matches.length ? '항목 ID가 중복되었습니다. ' + id : '항목 ID를 찾을 수 없습니다. ' + id);
      return 1;
    }
    console.log(hashItem(matches[0]));
    return 0;
  }

  const result = validateAllContent(lessonFiles, privateData);
  for (const error of result.errors) console.error(error);
  for (const warning of result.warnings) console.warn('경고: ' + warning);

  if (command === 'check') {
    for (const type of contentTypes) {
      console.log(type + ': ' + formatCounts(result.typeCounts[type]));
    }
    console.log('전체: ' + formatCounts(result.counts));
    if (result.audioCheck.skipped) {
      console.log('오디오 검사 건너뜀 (' + result.audioCheck.reason + ')');
    } else {
      console.log('오디오 검사 완료 (' + result.audioCheck.checked + '개)');
    }
    if (!result.errors.length) console.log('검사 통과');
    return result.errors.length ? 1 : 0;
  }

  const { count, messages, chunkFiles } = await exportContent(root, result);
  for (const message of messages) console.log(message);
  if (!count) return 1;
  console.log(count + '개 강의를 dist/content.json에 저장했습니다.');
  console.log('경량 색인(dist/worker-index.json)과 정적 청크 ' + chunkFiles.length + '개(build/content/)를 저장했습니다.');
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error('명령을 완료할 수 없습니다.' + (error.code ? ' (' + error.code + ')' : ''));
  process.exitCode = 1;
}
