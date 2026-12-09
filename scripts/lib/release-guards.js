'use strict';

/**
 * release-guards.js —— 发版前的两道人命关（借鉴清单 B5，P0 低成本）。
 *
 * 上游为什么补这一条（commit `8b599c6`）：发版脚本在 push 之前不检查工作区/待推提交，
 * 于是「今天顺手改的一个文件」「上次没推上去的两个提交」会被**打包进这一版**，
 * 而且是以一个 `chore: 1.42.2（…）` 的提交名混进去 —— 发完之后没人能说清那一版到底含了什么。
 *
 * 本项目 `scripts/release.js` 原来只有第一道（工作区必须干净），**缺第二道**：
 * `git log origin/master..HEAD` 非空 = 本地有没推上去的提交，脚本会连着一起推。
 *
 * 这里做成纯函数：判定与文案一处定义，脚本只负责把 git 的输出喂进来，
 * 单测直接喂夹具（不需要真的有一个 git 仓库）。
 *
 * @param {{dirty?: string, branch?: string, aheadCount?: number, aheadList?: string, hasUpstream?: boolean}} input
 * @returns {{ok: boolean, problems: Array<{code: string, text: string}>, hint: string}}
 */
function releaseGuard(input) {
  const i = input || {};
  const problems = [];
  const dirty = String(i.dirty || '').trim();
  const branch = String(i.branch || '').trim();
  const ahead = Number(i.aheadCount);
  const aheadList = String(i.aheadList || '').trim();

  if (dirty) {
    problems.push({ code: 'dirty', text: `工作区有未提交改动：\n${dirty}` });
  }
  if (branch && branch !== 'master') {
    // 脚本第 5 步写死 `git push origin master`，在别的分支上发版等于把一条「不在 master 的提交」
    // 以一个看起来很正常的名字推上去（或者推了个空）。这条检查比 dirty 更便宜也更重要。
    problems.push({ code: 'branch', text: `当前分支是 ${branch}，发版必须在 master 上（脚本只会 push origin master）` });
  }
  if (i.hasUpstream !== false && Number.isFinite(ahead) && ahead > 0) {
    problems.push({
      code: 'unpushed',
      text: `本地有 ${ahead} 个提交还没推到 origin/master，会被这次发版一起带上：\n${aheadList || '（清单为空，请手动 git log origin/master..HEAD）'}`,
    });
  }

  return {
    ok: problems.length === 0,
    problems,
    hint: problems.length
      ? '先处理上面的问题再发版：提交/清理工作区 → 切到 master → git push origin master（或确认那些提交本来就该进这一版）'
      : '',
  };
}

module.exports = { releaseGuard };
