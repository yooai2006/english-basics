import { exportContent, hashItem, itemGroups, loadLessons, validateLessons } from './content.js';

async function main([command, id, ...extra]) {
  if (extra.length || !['check', 'hash', 'export'].includes(command) || (command === 'hash' ? !id : id !== undefined)) {
    console.error('사용법은 npm run check, npm run hash -- <항목 ID>, npm run export입니다.');
    return 1;
  }

  const root = process.cwd();
  const files = await loadLessons(root);
  if (command === 'hash') {
    const matches = [];
    for (const { lesson } of files) {
      for (const group of Object.keys(itemGroups)) {
        if (Array.isArray(lesson?.[group])) {
          matches.push(...lesson[group].filter((item) => item?.id === id));
        }
      }
    }
    if (matches.length !== 1) {
      console.error(matches.length ? '항목 ID가 중복되었습니다. ' + id : '항목 ID를 찾을 수 없습니다. ' + id);
      return 1;
    }
    console.log(hashItem(matches[0]));
    return 0;
  }

  const result = validateLessons(files);
  for (const error of result.errors) console.error(error);
  if (command === 'check') {
    console.log(Object.entries(result.counts).map(([status, count]) => status + ' ' + count + '개').join(' · '));
    if (!result.errors.length) console.log('검사 통과');
    return result.errors.length ? 1 : 0;
  }

  const { count, messages } = await exportContent(root, result);
  for (const message of messages) console.log(message);
  if (!count) return 1;
  console.log(count + '개 강의를 dist/content.json에 저장했습니다.');
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error('명령을 완료할 수 없습니다.' + (error.code ? ' (' + error.code + ')' : ''));
  process.exitCode = 1;
}
