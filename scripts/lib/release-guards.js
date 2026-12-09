'use strict';

/**
 * release-guards.js —— 发版前的闸门（借鉴清单 B5，P0 低成本）。
 *
 * 上游为什么补这一条（commit `8b599c6`）：发版脚本在 push 之前不检查工作区/待推提交，
 * 于是「今天顺手改的一个文件」「上次没推上去的两个提交」会被**打包进这一版**，
 * 而且是以一个 `chore: 1.42.2（…）` 的提交名混进去 —— 发完之后没人能说清那一版到底含了什么。
 *
 * ⚠️ 1.43.0 修正（本条第一次真机使用就暴露）：
 * 本脚本的流程是「本地提交 → 构建 → push master → 建 Release」，也就是说
 * **本地领先 origin/master 是发版的正常状态**。原来把 `ahead > 0` 判成失败，
 * 于是第一次用就把自己拦在门外（`1.43.0` 发版实况：`✗ 本地有 1 个提交还没推到 origin/master`）。
 *
 * 现在按「能不能在本地判定」分成两道：
 *   · 发版前 `releaseGuard`：只拦**确定有问题**的两件事 —— 工作区脏、不在 master；
 *     待推提交数降级为 `include`（打印出来，让人知道这一版会带上什么），不拦。
 *   · push 之后 `pushGuard`：真正确认「推送落地了」—— 远端跟踪分支上确实有 HEAD。
 *     这才是上游那条检查真正想防的东西（tag 指向一个远端不可达的提交）。
 *
 * 纯函数：判定与文案一处定义，脚本只负责把 git 的输出喂进来，单测直接喂夹具。
 */

/**
 * 发版前：拦「工作区脏」与「不在 master」，并把待推提交作为提示带出。
 *
 * @param {{dirty?: string, branch?: string, aheadCount?: number, aheadList?: string, hasUpstream?: boolean}} input
 * @returns {{
 *   ok: boolean,
 *   problems: Array<{code: string, text: string}>,
 *   hint: string,
 *   include: {count: number, list: string},
 * }}
 */
function releaseGuard(input) {
  const i = input || {};
  const problems = [];
  const dirty = String(i.dirty || '').trim();
  const branch = String(i.branch || '').trim();
  const aheadRaw = Number(i.aheadCount);
  // NaN / 负数 / 无上游 → 一律当 0（「查不了」不是「有问题」，但也不该编出一个数字）
  const ahead = i.hasUpstream === false || !Number.isFinite(aheadRaw) || aheadRaw < 0 ? 0 : Math.floor(aheadRaw);
  const aheadList = String(i.aheadList || '').trim();

  if (dirty) {
    problems.push({ code: 'dirty', text: `工作区有未提交改动：\n${dirty}` });
  }
  if (branch && branch !== 'master') {
    // 脚本第 5 步写死 `git push origin master`，在别的分支上发版等于把一条「不在 master 的提交」
    // 以一个看起来很正常的名字推上去（或者推了个空）。这条检查比 dirty 更便宜也更重要。
    problems.push({ code: 'branch', text: `当前分支是 ${branch}，发版必须在 master 上（脚本只会 push origin master）` });
  }

  return {
    ok: problems.length === 0,
    problems,
    hint: problems.length
      ? '先处理上面的问题再发版：提交/清理工作区 → 切到 master'
      : '',
    // 提示项：不拦，但要让「这一版会带上哪几个提交」留在日志里
    include: { count: ahead, list: ahead > 0 ? aheadList : '' },
  };
}

/**
 * push 之后：确认「远端跟踪分支上已经有 HEAD」。
 *
 * 为什么放在 push 之后：`git push` 返回 0 不等于远端更新了（推到了别的远端、
 * 代理把请求吃了、pre-push 钩子跳过、或者干脆忘了 push 就建 tag）。
 * tag 一旦指向远端不可达的提交，Release 页面上的 zip 与源码对不上，而且很难查。
 *
 * @param {{hasUpstream?: boolean, aheadCount?: number, aheadList?: string}} input
 * @returns {{ok: boolean, skipped: boolean, problems: Array<{code: string, text: string}>, hint: string}}
 */
function pushGuard(input) {
  const i = input || {};
  // 取不到 origin/master（新克隆没 fetch / 没有 origin）→ 跳过，不制造假红
  if (i.hasUpstream === false) {
    return { ok: true, skipped: true, problems: [], hint: '' };
  }
  const raw = Number(i.aheadCount);
  const ahead = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  if (!ahead) return { ok: true, skipped: false, problems: [], hint: '' };
  const list = String(i.aheadList || '').trim();
  return {
    ok: false,
    skipped: false,
    problems: [{
      code: 'push-not-landed',
      text: `推送没落地：origin/master 上还差 ${ahead} 个提交\n${list || '（清单为空，请手动 git log origin/master..HEAD）'}`,
    }],
    hint: '先 git push origin master 把提交推上去，再建 Release（否则 tag 指向远端不可达的提交）',
  };
}

module.exports = { releaseGuard, pushGuard };
