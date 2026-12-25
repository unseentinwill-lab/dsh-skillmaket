/**
 * dsh-skillmaket — client half.
 *
 * 左侧栏「技能市场」面板(sidebar.panellist + main keyed 槽;不再占用「插件」页的 tab):
 * - 市场:搜索 / 分类 / 排序 / 免费·付费筛选,卡片行与「发现」同观感;点标题看详情
 * - 登录:页头「登录」弹窗提供 SkillPie（官网配对登录）与 SkillHub（手机验证码
 *   或 API Token）两种方式;令牌落宿主凭据(进程重启不丢);面板只拿到用户信息
 * - 账户区:头像昵称左边是「会员」「积分」两个入口(照官网头部),都在插件内打开充值/开通会员弹窗
 * - 付费技能:点「N积分」→(未登录先配对登录)→ 面板弹解锁确认 → 宿主 purchase 扣积分并安装;
 *   积分不足可就地充值/开通会员。登录前点的技能记进 sessionStorage 的流程,登录后接着弹
 *   (插件页只挂载当前 tab)
 * - 已安装:DSH 技能目录($DSH_AGENTS_HOME/skills 与 $DSH_HOME/skills)里的技能,可看 SKILL.md、更新(本插件装的)
 *
 * 样式只用 --dsw-alias-* 主题 token;可见文字走 ctx.locale。
 */
window.__ModuleLoader__.load({
  id: 'dsh-skillmaket',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useLayoutEffect, useRef } = React
    const NS = 'dsh-skillmaket'
    const ROUTE = '/dsh-skillmaket/api'
    const PANEL_KEY = 'skillmaket'
    const GITHUB_URL = 'https://github.com/skillpie/dsh-plugins'
    const PANEL_ORDER = 21 // 侧栏 panellist 按 order 升序排(与 dsh-vibeboard 同档)
    const OVERLAY_SLOT = 'shell.overlay'
    const PAGE_SIZE = 24
    /** 「最近收录」一页的张数(一屏三张 → 四屏)。 */
    const LATEST_PAGE = 9 // 「最近收录」固定 3 屏(每屏 3 张),不再滚动加载
    const LATEST_FETCH = LATEST_PAGE + 6 // 多取几张:剔掉已安装的之后还能铺满 3 屏
    const RAIL_TICK_MS = 5000 // 自动翻页间隔
    const PAIR_TICK_MS = 2000
    const PAY_TICK_MS = 5000 // 照官网充值弹窗的轮询节奏
    const FLOW_TTL_MS = 15 * 60 * 1000
    // 会员档位的兜底表(宿主镜像,与 lib/market.js MEMBERSHIP_TIERS 同值):站点 /api/membership 没回来时用它展示
    const MEMBERSHIP_TIERS_FALLBACK = {
      GOLD: { label: '黄金会员', price: 49, originalPrice: 99, maxPrice: 100, cloneQuota: 20, downloadQuota: 20, agentGrant: false },
      PLATINUM: { label: '白金会员', price: 99, originalPrice: 199, maxPrice: 300, cloneQuota: 99, downloadQuota: 99, agentGrant: true },
      DIAMOND: { label: '钻石会员', price: 199, originalPrice: 399, maxPrice: null, cloneQuota: null, downloadQuota: null, agentGrant: true },
    }
    const NOTICE_TTL_MS = 6000
    const STORAGE_FLOW = 'dsh-skillmaket.flow'
    // Star 引导只自动弹一次(手动点入口仍可随时打开):已有技能的用户在下次新装时也能看到
    const STORAGE_STAR_SEEN = 'dsh-skillmaket.star-prompted'
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_STAR_SEEN) == null && localStorage.getItem('dsh-skillpie.star-prompted') === '1') {
        localStorage.setItem(STORAGE_STAR_SEEN, '1')
      }
    } catch { /* 兼容旧键失败不影响引导 */ }
    // 登录态/积分首屏缓存(sessionStorage):挂载即显,后台 api('me') 回来再校准
    const STORAGE_ME = 'dsh-skillmaket.me'
    const ME_CACHE_TTL = 7 * 24 * 60 * 60 * 1000 // 超过 7 天的旧登录态不再顶上,避免长期离线后显错
    // 市场首屏缓存(sessionStorage):键带版本,按「天」判定新鲜度(同一天内直接用,跨天后台静默刷新)。
    // 只在「无条件浏览」时写入/命中——搜索、分类等走网络
    const STORAGE_MARKET = 'dsh-skillmaket.market'
    // 「最近收录」客户端缓存:1 小时。exclude(已安装列表)变了的仍要重取,不然卸掉的技能还挂在栏里
    const STORAGE_LATEST = 'dsh-skillmaket.latest'
    const LATEST_TTL = 60 * 60 * 1000
    const marketDayKey = () => {
      const d = new Date()
      return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
    }
    // 会员弹窗的限时优惠倒计时:照官网的 3 天滚动周期 + 固定锚点(所有用户周期一致,归零自动重置)
    const LIMITED_PERIOD_MS = 3 * 24 * 3600 * 1000
    const LIMITED_ANCHOR = Date.UTC(2026, 0, 1)
    const limitedCountdownText = (ms) => {
      const total = Math.max(0, Math.floor(ms / 1000))
      const pad = (n) => n.toString().padStart(2, '0')
      return `${Math.floor(total / 86400)}天 ${pad(Math.floor((total % 86400) / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`
    }
    const SORTS = ['comprehensive', 'latest', 'downloads', 'likes', 'updated']
    const FILTERS = ['all', 'free', 'paid']

    const zh = {
      tabTitle: '技能市场',
      pageTitle: '技能市场',
      pageSubtitle: '发现技能 · 一键安装 · 发布创作',
      searchPlaceholder: '搜索技能',
      searchLabel: '搜索技能',
      modeSkill: '技能',
      categoryLabel: '分类',
      allCategories: '全部',
      sourceLabel: '技能来源',
      sourceAll: '全部',
      sourceSkillpie: 'SkillPie',
      sourceSkillhub: 'Skillhub',
      sourceEmptyTitle: '请选择技能来源',
      sourceEmptyHint: '勾选 SkillPie 或 Skillhub 即可查看技能',
      sourceUnavailable: '{sources} 暂时无法访问，已显示其他来源',
      sourceNeedsSkillpie: '我的发布仅支持 SkillPie，请先勾选 SkillPie',
      categoryCount: '{name}({n})',
      latestTitle: '最近收录',
      featuredTitle: '精选技能',
      featuredRefresh: '刷新精选技能',
      railPrev: '向左翻',
      railNext: '向右翻',
      invokeHint: '在对话里输入 {cmd} 调用这个技能',
      sortLabel: '排序',
      sortComprehensive: '综合排序',
      sortLatest: '最新上架',
      sortDownloads: '最多下载',
      sortLikes: '最多点赞',
      sortUpdated: '最近更新',
      filterLabel: '价格筛选',
      filterAll: '全部',
      filterFree: '免费',
      filterPaid: '付费',
      paid: '付费',
      purchased: '已购买',
      featured: '精选',
      installedTag: '已安装',
      login: '登录',
      loginTabSkillpie: 'SkillPie',
      loginTabSkillhub: 'SkillHub',
      loginPieLead: '登录后可解锁付费技能、管理会员与积分，并发布技能。',
      loginPieCurrent: '当前账号：{name}',
      loginPieAction: '使用 SkillPie 登录',
      loginHubLead: '使用 SkillHub 手机号验证码登录。浏览和安装 SkillHub 技能无需登录。',
      loginHubCurrent: '已登录 SkillHub：{name}',
      loginHubLogout: '退出 SkillHub 登录',
      loginPhone: '手机号',
      loginPhonePlaceholder: '输入 11 位手机号',
      loginCode: '验证码',
      loginCodePlaceholder: '6 位验证码',
      loginSendCode: '获取验证码',
      loginSendingCode: '发送中…',
      loginResendIn: '{seconds}s 后重发',
      loginSubmit: '登录',
      loginSubmitting: '登录中…',
      loginTokenToggleShow: '使用 API Token 登录',
      loginTokenToggleHide: '改用手机验证码登录',
      loginTokenHint: '也可以先在 SkillHub 官网用微信/手机号登录，再到「个人中心 → API keys」创建 Personal Token，粘贴到这里。创建 Token 可能需要先完成实名。',
      loginTokenPlaceholder: '粘贴 API Token',
      loginTokenSubmit: '用 Token 登录',
      loginTokenSubmitting: '登录中…',
      loginNeedPhone: '请输入正确的 11 位手机号',
      loginNeedCode: '请输入短信验证码',
      loginSmsInvalid: '验证码错误或已过期',
      loginNeedToken: '请输入 SkillHub API Token',
      loginTokenInvalid: 'Token 无效或已过期',
      loginRateLimited: '操作过于频繁，请稍后重试',
      loginSmsExpired: '验证码已过期，请重新获取',
      loginSessionMissing: '登录会话未保存成功，请改用 API Token 登录',
      hubAccountTitle: 'SkillHub 账号，点击管理登录',
      logout: '退出登录',
      enterSite: '进入官网',
      walletLabel: '会员与积分',
      member: '会员',
      memberTitle: '高级会员',
      points: '积分',
      pointsTitle: '积分充值',
      checkIn: '签到领积分',
      checkInDoneTitle: '已签到',
      star: 'Star',
      starCtaTitle: '去 GitHub 点 Star',
      starTitle: '给技能派点个 Star',
      starLead: '喜欢技能派？去 GitHub 给我们点个 Star，支持项目持续更新。',
      starStep1: '打开 GitHub 仓库页面',
      starStep2: '点击右上角的 Star 按钮',
      starNote: 'Star 后可以随时取消，不会影响你的账号与数据。',
      starGo: '去 GitHub 点 Star',
      starLater: '稍后再说',
      checkInAlready: '今天已经签到过了',
      checkInSuccess: '签到成功!获得{points}积分',
      checkInFailed: '签到失败,请稍后重试',
      loggedIn: '{name}',
      loading: '加载中…',
      loadMore: '加载更多',
      endOfList: '没有更多了',
      retry: '重试',
      refresh: '刷新',
      resultCount: '共 {n} 个技能',
      emptyTitle: '没有匹配的技能',
      emptyHint: '换个关键词或分类试试',
      install: '安装',
      installing: '安装中…',
      installed: '已安装',
      update: '更新',
      updating: '更新中…',
      unlockInstall: '{price}积分',
      unlockInstallAria: '用{price}积分解锁',
      openSite: '在官网打开',
      pairStarting: '正在发起登录…',
      pairWaiting: '已打开浏览器,请在官网完成登录;完成后这里会自动继续',
      pairWaitingWithNext: '请先在浏览器里完成登录,登录后会自动打开「{title}」的解锁确认',
      pairNotOpened: '浏览器没有自动打开?点这里',
      pairOpen: '没有自动打开?点这里',
      cancel: '取消',
      pairExpired: '登录等待超时,请重新登录',
      pairFailed: '登录失败:{error}',
      loginAgain: '重新登录',
      loginDone: '登录成功',
      logoutDone: '已退出登录',
      noticeInstalled: '已安装「{title}」到 {path}',
      noticeUpdated: '已更新「{title}」',
      buyTitle: '解锁技能',
      buySkillLabel: '技能名称',
      buyCostLabel: '消耗',
      buyPointsUnit: '积分',
      buyBalanceLabel: '当前余额',
      buyAfterLabel: '购后余额',
      buyRecharge: '去充值',
      buyMemberHint: '{tier}可免费下载此技能',
      buyMemberGo: '去开通',
      buyMemberPrimary: '开通{tier} ¥{price}/年免费下载',
      buyUsePoints: '仍用 {price} 积分解锁',
      buyConfirm: '确认解锁',
      buyConfirming: '解锁中…',
      buyDone: '已解锁并安装「{title}」到 {path}',
      buyShortBy: '积分不足,还差 {n} 积分',
      buyFailed: '解锁失败:{error}',
      noticeLimit: '今日免费下载次数已用完，开通黄金会员 ¥49/年可继续下载',
      errorNetwork: '连不上 skillpie.cn,请检查网络后重试',
      errorGeneric: '出错了:{error}',
      downloads: '{n} 次下载',
      likes: '{n} 个赞',
      versionStat: '版本 {version}',
      updatedAt: '更新于 {date}',
      version: '版本 {version}',
      size: '大小 {size}',
      installedTitle: '已安装',
      installedEmpty: '还没有安装技能',
      installedEmptyHint: '回到技能派挑一个试试',
      managed: '技能派安装',
      unmanaged: '手动安装',
      viewFile: '查看 SKILL.md',
      uninstall: '卸载',
      uninstallConfirm: '确认卸载',
      uninstalling: '卸载中…',
      uninstallHint: '再点一次确认:删除本机技能目录',
      noticeUninstalled: '已卸载 {title}',
      pathLabel: '位置',
      back: '返回技能派',
      backList: '返回已安装',
      descriptionTitle: '技能介绍',
      usageTitle: '使用说明',
      documentTitle: 'SKILL.md',
      paidHint: '付费技能,购买后可查看完整 SKILL.md',
      authorLabel: '作者',
      categoryField: '分类',
      dismiss: '关闭',
      unknownAuthor: '未知',
      // 充值 / 开通会员(微信支付,站内完成)
      payRechargeTitle: '积分充值',
      payMemberTitle: '开通会员',
      payPointsUnit: '积分',
      payBonus: '赠送 {n} 积分',
      payPerYear: '/年',
      payBenefits: '每日免费下载 {download},智能克隆 {clone}',
      payRechargeTitleLead: '积分',
      payRechargeTitleTail: '充值',
      payRechargeBalanceLabel: '当前积分:',
      payRechargeDue: '应付金额',
      payRechargeGain: '获得 {points} 积分',
      payRechargeBonusNote: '含赠送 {bonus} 积分',
      payRechargePayNow: '立即支付',
      payRechargePaying: '正在支付...',
      payRechargeAuto: '微信支付 · 支付完成后自动到账',
      payRechargeSafe: '安全支付',
      payRechargeInstant: '即时到账',
      payRechargeNeverExpire: '永不过期',
      payRechargeBonusTag: '赠{bonus}',
      payMemberTitleLead: '高级',
      payMemberTitleTail: '会员',
      payMemberSubtitle: '一次开通，全年无忧',
      payLimitReason: '今日免费下载次数已用完，开通会员后即可继续下载',
      payUsage: '今日免费下载已用 {used}/{quota} 次',
      payUsageUnlimited: '今日免费下载不限次',
      payNormalMember: '普通会员',
      payFreeQuota: '每日免费下载 5 次',
      payCurrentTierBadge: '当前档位',
      payTierCurrent: '当前',
      payFreePrice: '免费',
      payBenefitDownload: '每日免费下载 {quota}',
      payBenefitMaxPrice: '任意 {price} 积分以内的技能免费下载',
      payBenefitAllPrice: '任意价格的技能免费下载',
      payOriginalPrefix: '原价：',
      payExpiredTag: '(已过期)',
      payValidUntil: '有效期至 {date}',
      payBenefitAgent: '自动开通推广代理，享推广分佣',
      payUnlimited: '不限次',
      payTimes: '{n} 次',
      payActionOpen: '开通 ¥{price}{perYear}',
      payActionUpgrade: '升级 ¥{price}{perYear}',
      payActionRenew: '续费 ¥{price}{perYear}',
      payActionLower: '当前等级更高',
      payActionTopup: '微信支付 ¥{price}',
      payCurrent: '当前:{label},有效期至 {date}',
      payCurrentExpired: '当前:{label},已到期',
      payLimitedBadge: '限时',
      payLimitedCountdown: '限时优惠倒计时：{time}',
      payScanTitle: '微信扫一扫付款',
      payScanHint: '请使用微信扫一扫,扫描二维码完成支付',
      payScanDone: '打开微信「扫一扫」完成支付',
      payLater: '暂不支付',
      payScanAmount: '应付金额',
      payScanGain: '到账 {points} 积分',
      payScanGainBonus: '到账 {points} 积分(含赠送 {bonus})',
      payScanGainMember: '开通 {label}',
      payQrBroken: '二维码加载不出来',
      payOpenBrowser: '在浏览器中打开支付页',
      payExpiresIn: '二维码 {time} 后失效',
      payExpired: '订单已过期,请重新下单',
      payCancel: '取消订单',
      paySuccessPoints: '充值成功,积分已到账',
      paySuccessMember: '会员开通成功',
      payWaiting: '等待付款…',
      payCheckNow: '我已付款',
      payCreating: '正在下单…',
      payLoading: '正在加载…',
      payKeepWaiting: '稍后再付(保留订单)',
      payStripWaiting: '{title}:订单待付款',
      payResume: '继续付款',
      rechargeHint: '1 元 = 10 积分,到账后可用于解锁付费技能',
      publish: '发布技能',
      mine: '我的发布',
      mineHint: '只看自己发布的技能',
      mineOnHint: '正在只看自己的发布,再点一次恢复全部',
      mineEmptyTitle: '还没有发布过技能',
      mineEmptyHint: '用「发布技能」把本地技能发上来,发过的都会出现在这里',
      mineNeedLogin: '登录后可以查看自己的发布',
      hiddenInstalledHint: '已安装的技能不再显示,可以在「已安装」里查看',
      pairWaitingForMine: '请先在浏览器里完成登录,登录后会自动打开「我的发布」',
      publishTitle: '发布技能',
      publishStepSelect: '选择本地技能',
      publishStepForm: '确认信息',
      publishStepDone: '发布完成',
      publishSearch: '搜索本地技能',
      publishSearchLabel: '搜索本地技能',
      publishEmpty: '本地技能库里没有匹配的技能',
      publishAllExists: '本地技能都已发布到技能派',
      publishNoSkills: '本地技能库是空的,先安装或创建一个技能',
      publishCheckingAll: '正在检查本地技能…',
      publishReady: '可发布',
      publishExists: '技能派已存在',
      publishExistsBy: '{name} 发布的 v{version}',
      publishNoSkillMd: '缺少 SKILL.md',
      publishBroken: '无法打包',
      publishUnchecked: '未检查',
      publishFiles: '{n} 个文件 · {size}',
      publishExcluded: '已排除 {n} 个无关文件(.env、node_modules、软链等)',
      publishName: '技能名称',
      publishSlug: '技能标识 /{slug}',
      publishCategory: '分类',
      publishDescription: '简介',
      publishDescriptionHint: '默认取 SKILL.md 的 description',
      publishUsage: '使用说明',
      publishUsageHint: '可选;展示在详情页,告诉用户什么时候、怎么用',
      publishFree: '发布后是免费技能;要改成付费请到技能派后台',
      publishPricing: '定价',
      publishFreeHint: '任何人都能免费安装',
      publishPricingFree: '免费',
      publishTabFree: '免费技能',
      publishTabPaid: '付费技能',
      publishPrice: '价格',
      publishPriceUnit: '积分',
      publishPriceHint: '1 元 = 10 积分,用户付费后可下载',
      publishPriceInvalid: '付费技能的价格须是 1 ~ 9999 的整数积分',
      publishPaidSummary: '{price} 积分',
      publishSubmit: '发布',
      publishSubmitting: '打包并发布中…',
      publishBack: '返回',
      publishCancel: '取消',
      publishClose: '关闭',
      publishView: '查看',
      publishDoneText: '「{name}」已发布到技能派(v{version}),刷新列表即可看到。',
      publishNeedLogin: '登录状态已失效,请重新登录后再发布。',
      publishFailed: '发布失败',
      pairWaitingForPublish: '请先在浏览器里完成登录,登录后会自动打开发布窗口',
      // 斜杠菜单与快捷详情弹窗
      slashGroup: '技能市场',
      quickNeedLogin: '请先在「技能市场」页登录技能派',
      quickPayInTab: '积分不足:请到「技能市场」页充值或开通会员后再解锁',
      quickInstalledDone: '安装成功,可在「技能市场 → 已安装」查看',
    }
    const en = {
      tabTitle: 'Skill market',
      pageTitle: 'Skill market',
      pageSubtitle: 'Discover · Install · Publish skills',
      searchPlaceholder: 'Search skills',
      searchLabel: 'Search skills',
      modeSkill: 'Skills',
      categoryLabel: 'Category',
      allCategories: 'All',
      sourceLabel: 'Skill source',
      sourceAll: 'All',
      sourceSkillpie: 'SkillPie',
      sourceSkillhub: 'Skillhub',
      sourceEmptyTitle: 'Choose a skill source',
      sourceEmptyHint: 'Select SkillPie or Skillhub to view skills',
      sourceUnavailable: '{sources} is temporarily unavailable; showing the other source',
      sourceNeedsSkillpie: 'My skills are SkillPie only; select SkillPie first',
      categoryCount: '{name}({n})',
      latestTitle: 'Recently added',
      featuredTitle: 'Featured',
      featuredRefresh: 'Refresh featured skills',
      railPrev: 'Scroll left',
      railNext: 'Scroll right',
      invokeHint: 'Type {cmd} in a conversation to use this skill',
      sortLabel: 'Sort',
      sortComprehensive: 'Recommended',
      sortLatest: 'Newest',
      sortDownloads: 'Most downloaded',
      sortLikes: 'Most liked',
      sortUpdated: 'Recently updated',
      filterLabel: 'Price filter',
      filterAll: 'All',
      filterFree: 'Free',
      filterPaid: 'Paid',
      paid: 'Paid',
      purchased: 'Purchased',
      featured: 'Featured',
      installedTag: 'Installed',
      login: 'Sign in',
      loginTabSkillpie: 'SkillPie',
      loginTabSkillhub: 'SkillHub',
      loginPieLead: 'Sign in to unlock paid skills, manage your membership and points, and publish skills.',
      loginPieCurrent: 'Signed in as {name}',
      loginPieAction: 'Sign in with SkillPie',
      loginHubLead: 'Sign in with your SkillHub phone number. Browsing and installing SkillHub skills works without signing in.',
      loginHubCurrent: 'Signed in to SkillHub as {name}',
      loginHubLogout: 'Sign out of SkillHub',
      loginPhone: 'Phone number',
      loginPhonePlaceholder: '11-digit phone number',
      loginCode: 'Verification code',
      loginCodePlaceholder: '6-digit code',
      loginSendCode: 'Send code',
      loginSendingCode: 'Sending…',
      loginResendIn: 'Resend in {seconds}s',
      loginSubmit: 'Sign in',
      loginSubmitting: 'Signing in…',
      loginTokenToggleShow: 'Sign in with an API Token',
      loginTokenToggleHide: 'Use phone verification instead',
      loginTokenHint: 'Sign in at skillhub.cn first, then open Dashboard → API keys, create a Personal Access Token and paste it here. Creating a token may require identity verification.',
      loginTokenPlaceholder: 'Paste API Token',
      loginTokenSubmit: 'Sign in with token',
      loginTokenSubmitting: 'Signing in…',
      loginNeedPhone: 'Enter a valid 11-digit phone number',
      loginNeedCode: 'Enter the verification code',
      loginSmsInvalid: 'The verification code is incorrect or expired',
      loginNeedToken: 'Enter a SkillHub API Token',
      loginTokenInvalid: 'The token is invalid or expired',
      loginRateLimited: 'Too many requests. Try again later.',
      loginSmsExpired: 'The verification code expired. Send a new one.',
      loginSessionMissing: 'Could not save the SkillHub session. Try signing in with an API Token.',
      hubAccountTitle: 'SkillHub account — click to manage sign-in',
      logout: 'Sign out',
      enterSite: 'Open skillpie.cn',
      walletLabel: 'Membership and points',
      member: 'Membership',
      memberTitle: 'Premium membership',
      points: 'Points',
      pointsTitle: 'Top up points',
      checkIn: 'Earn points',
      checkInDoneTitle: 'Checked in',
      star: 'Star',
      starCtaTitle: 'Star on GitHub',
      starTitle: 'Star SkillPie on GitHub',
      starLead: 'Like SkillPie? Give us a Star on GitHub to support ongoing updates.',
      starStep1: 'Open the GitHub repository page',
      starStep2: 'Click the Star button in the top-right corner',
      starNote: 'You can unstar at any time. It will not affect your account or data.',
      starGo: 'Star on GitHub',
      starLater: 'Maybe later',
      checkInAlready: 'Already checked in today',
      checkInSuccess: 'Checked in! Got {points} points',
      checkInFailed: 'Check-in failed. Please try again later',
      loggedIn: '{name}',
      loading: 'Loading…',
      loadMore: 'Load more',
      endOfList: 'End of list',
      retry: 'Retry',
      refresh: 'Refresh',
      resultCount: '{n} skills',
      emptyTitle: 'No matching skills',
      emptyHint: 'Try another keyword or category',
      install: 'Install',
      installing: 'Installing…',
      installed: 'Installed',
      update: 'Update',
      updating: 'Updating…',
      unlockInstall: '{price} pts',
      unlockInstallAria: 'Unlock with {price} pts',
      openSite: 'Open on skillpie.cn',
      pairStarting: 'Starting sign-in…',
      pairWaiting: 'Finish signing in within the browser; this continues automatically',
      pairWaitingWithNext: 'Sign in within the browser first; the unlock confirmation for "{title}" opens afterwards',
      pairNotOpened: 'Browser did not open? Click here',
      pairOpen: 'Did not open? Click here',
      cancel: 'Cancel',
      pairExpired: 'Sign-in timed out, please try again',
      pairFailed: 'Sign-in failed: {error}',
      loginAgain: 'Sign in again',
      loginDone: 'Signed in',
      logoutDone: 'Signed out',
      noticeInstalled: 'Installed "{title}" to {path}',
      noticeUpdated: 'Updated "{title}"',
      buyTitle: 'Unlock skill',
      buySkillLabel: 'Skill',
      buyCostLabel: 'Cost',
      buyPointsUnit: 'points',
      buyBalanceLabel: 'Balance',
      buyAfterLabel: 'After purchase',
      buyRecharge: 'Top up',
      buyMemberHint: '{tier} downloads this skill for free',
      buyMemberGo: 'Join',
      buyMemberPrimary: 'Join {tier} ¥{price}/yr and download free',
      buyUsePoints: 'Use {price} pts instead',
      buyConfirm: 'Confirm unlock',
      buyConfirming: 'Unlocking…',
      buyDone: 'Unlocked and installed "{title}" to {path}',
      buyShortBy: 'Not enough points, {n} more needed',
      buyFailed: 'Unlock failed: {error}',
      noticeLimit: 'Daily free downloads used up; join Gold membership for ¥49/yr to continue',
      errorNetwork: 'Cannot reach skillpie.cn; check the network and retry',
      errorGeneric: 'Something went wrong: {error}',
      downloads: '{n} downloads',
      likes: '{n} likes',
      versionStat: 'Version {version}',
      updatedAt: 'Updated {date}',
      version: 'Version {version}',
      size: 'Size {size}',
      installedTitle: 'Installed',
      installedEmpty: 'No skills installed yet',
      installedEmptyHint: 'Pick one from the SkillPie tab',
      managed: 'Installed by SkillPie',
      unmanaged: 'Installed manually',
      viewFile: 'View SKILL.md',
      uninstall: 'Uninstall',
      uninstallConfirm: 'Confirm uninstall',
      uninstalling: 'Uninstalling…',
      uninstallHint: 'Click again to confirm: deletes the skill folder on this machine',
      noticeUninstalled: 'Uninstalled {title}',
      pathLabel: 'Location',
      back: 'Back to SkillPie',
      backList: 'Back to installed',
      descriptionTitle: 'About',
      usageTitle: 'Usage',
      documentTitle: 'SKILL.md',
      paidHint: 'Paid skill; the full SKILL.md is available after purchase',
      authorLabel: 'Author',
      categoryField: 'Category',
      dismiss: 'Dismiss',
      unknownAuthor: 'Unknown',
      payRechargeTitle: 'Top up points',
      payMemberTitle: 'Membership',
      payPointsUnit: 'pts',
      payBonus: '+{n} bonus',
      payPerYear: '/yr',
      payBenefits: '{download} free downloads/day, {clone} clones',
      payRechargeTitleLead: 'Top up ',
      payRechargeTitleTail: 'Points',
      payRechargeBalanceLabel: 'Balance:',
      payRechargeDue: 'Amount due',
      payRechargeGain: 'Get {points} pts',
      payRechargeBonusNote: 'Includes {bonus} bonus pts',
      payRechargePayNow: 'Pay now',
      payRechargePaying: 'Paying...',
      payRechargeAuto: 'WeChat Pay · Credited automatically after payment',
      payRechargeSafe: 'Secure payment',
      payRechargeInstant: 'Instant credit',
      payRechargeNeverExpire: 'Never expires',
      payRechargeBonusTag: '+{bonus} bonus',
      payMemberTitleLead: 'Premium ',
      payMemberTitleTail: 'Membership',
      payMemberSubtitle: 'One membership, worry-free all year',
      payLimitReason: 'Daily free downloads used up. Join membership to keep downloading.',
      payUsage: '{used}/{quota} free downloads used today',
      payUsageUnlimited: 'Unlimited free downloads today',
      payNormalMember: 'Free member',
      payFreeQuota: '5 free downloads per day',
      payCurrentTierBadge: 'Current plan',
      payTierCurrent: 'Current',
      payFreePrice: 'Free',
      payBenefitDownload: '{quota} free downloads per day',
      payBenefitMaxPrice: 'Free download of skills up to {price} pts',
      payBenefitAllPrice: 'Free download of any priced skill',
      payOriginalPrefix: 'Original: ',
      payExpiredTag: '(expired)',
      payValidUntil: 'Valid until {date}',
      payBenefitAgent: 'Auto-enroll as affiliate and earn commission',
      payUnlimited: 'Unlimited',
      payTimes: '{n}',
      payActionOpen: 'Subscribe ¥{price}{perYear}',
      payActionUpgrade: 'Upgrade ¥{price}{perYear}',
      payActionRenew: 'Renew ¥{price}{perYear}',
      payActionLower: 'Higher tier active',
      payActionTopup: 'Pay ¥{price} with WeChat',
      payCurrent: 'Current: {label}, valid until {date}',
      payCurrentExpired: 'Current: {label}, expired',
      payLimitedBadge: 'Limited',
      payLimitedCountdown: 'Limited-time offer ends in {time}',
      payScanTitle: 'Scan with WeChat to pay',
      payScanHint: 'Open WeChat and scan the QR code to pay',
      payScanDone: 'Open WeChat "Scan" to pay',
      payLater: 'Not now',
      payScanAmount: 'Amount due',
      payScanGain: '{points} pts will be credited',
      payScanGainBonus: '{points} pts will be credited (+{bonus} bonus)',
      payScanGainMember: 'Activates {label}',
      payQrBroken: 'QR code failed to load',
      payOpenBrowser: 'Open payment page in browser',
      payExpiresIn: 'QR code expires in {time}',
      payExpired: 'Order expired. Please place a new one.',
      payCancel: 'Cancel order',
      paySuccessPoints: 'Top-up successful, points credited',
      paySuccessMember: 'Membership activated',
      payWaiting: 'Waiting for payment…',
      payCheckNow: 'I have paid',
      payCreating: 'Placing order…',
      payLoading: 'Loading…',
      payKeepWaiting: 'Pay later (keep order)',
      payStripWaiting: '{title}: order awaiting payment',
      payResume: 'Resume payment',
      rechargeHint: '¥1 = 10 pts, usable to unlock paid skills',
      publish: 'Publish',
      mine: 'My skills',
      mineHint: 'Show only skills you published',
      mineOnHint: 'Showing only your skills; click again to show all',
      mineEmptyTitle: 'No published skills yet',
      mineEmptyHint: 'Publish a local skill with "Publish" and it shows up here',
      mineNeedLogin: 'Sign in to see your published skills',
      hiddenInstalledHint: 'Installed skills are hidden here; find them under "Installed"',
      pairWaitingForMine: 'Sign in within the browser first; your published skills open afterwards',
      publishTitle: 'Publish a skill',
      publishStepSelect: 'Choose a local skill',
      publishStepForm: 'Confirm details',
      publishStepDone: 'Published',
      publishSearch: 'Search local skills',
      publishSearchLabel: 'Search local skills',
      publishEmpty: 'No local skill matches',
      publishAllExists: 'Every local skill is already on SkillPie',
      publishNoSkills: 'Your local skill library is empty. Install or create a skill first.',
      publishCheckingAll: 'Checking local skills…',
      publishReady: 'Ready',
      publishExists: 'Already on SkillPie',
      publishExistsBy: 'v{version} by {name}',
      publishNoSkillMd: 'Missing SKILL.md',
      publishBroken: 'Cannot package',
      publishUnchecked: 'Not checked',
      publishFiles: '{n} files · {size}',
      publishExcluded: '{n} irrelevant files (.env, node_modules, symlinks…) were left out',
      publishName: 'Skill name',
      publishSlug: 'Skill id /{slug}',
      publishCategory: 'Category',
      publishDescription: 'Description',
      publishDescriptionHint: 'Defaults to the description in SKILL.md',
      publishUsage: 'Usage instructions',
      publishUsageHint: 'Optional; shown on the detail page',
      publishFree: 'Published skills are free; set a price on skillpie.cn afterwards if needed',
      publishPricing: 'Price setting',
      publishFreeHint: 'Anyone can install it for free',
      publishPricingFree: 'Free',
      publishTabFree: 'Free',
      publishTabPaid: 'Paid',
      publishPrice: 'Price',
      publishPriceUnit: 'points',
      publishPriceHint: '1 CNY = 10 points; users pay before they can download',
      publishPriceInvalid: 'A paid skill needs an integer price between 1 and 9999 points',
      publishPaidSummary: '{price} points',
      publishSubmit: 'Publish',
      publishSubmitting: 'Packaging and publishing…',
      publishBack: 'Back',
      publishCancel: 'Cancel',
      publishClose: 'Close',
      publishView: 'View',
      publishDoneText: '"{name}" is now on SkillPie (v{version}). Refresh the list to see it.',
      publishNeedLogin: 'Your sign-in has expired. Sign in again before publishing.',
      publishFailed: 'Publish failed',
      pairWaitingForPublish: 'Sign in within the browser first; the publish dialog opens afterwards',
      slashGroup: 'SkillPie market',
      quickNeedLogin: 'Sign in on the Skill market page first',
      quickPayInTab: 'Not enough points: top up or upgrade membership on the Skill market page, then unlock',
      quickInstalledDone: 'Installed. Find it under "Skill market → Installed"',
    }

    /** 宿主 locale 的 bind(NS):按当前语言取模板并插值 {name}。apply 时绑定。 */
    let T = (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key)

    // ── 小工具 ─────────────────────────────────────────────────────────────
    const cap = (value) => value.charAt(0).toUpperCase() + value.slice(1)
    // 价格 = 积分数(站点 price 字段本身就是积分,官网也直接按积分显示;1 元 = 10 积分)
    const PRICE = (points) => (Number(points) > 0 ? String(Math.trunc(Number(points))) : '')
    // 下载量、结果数按千分位显示(技能市场里的量级都不大,「1,234 次」比「1.2K 次」直观)
    const count = (() => {
      try { return new Intl.NumberFormat(undefined).format } catch { return (v) => String(v) }
    })()
    const DATE = (ms) => {
      const value = Number(ms)
      if (!Number.isFinite(value) || value <= 0) return ''
      try { return new Date(value).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) } catch { return '' }
    }
    const SIZE = (bytes) => {
      const value = Number(bytes)
      if (!Number.isFinite(value) || value <= 0) return ''
      if (value < 1024) return `${value} B`
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
      return `${(value / 1024 / 1024).toFixed(1)} MB`
    }
    const authorOf = (skill) => skill?.ownerDisplayName || skill?.author || ''
    const strOf = (value) => (value == null ? '' : String(value))
    /** 分类计数:1000 以上写成 16.6k 这种形式,1000 以下原样;没有计数返回空串。 */
    const kCount = (value) => {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return ''
      if (n >= 1e6) return compactStat(n)
      return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
    }
    /** 翻页追加:同一技能可能出现在相邻两页(排序按热度时会有移动);按来源 + normalizedName 去重,两个来源的同名技能都保留。 */
    function appendUnique(items, incoming) {
      const keyOf = (item) => `${item?.market || 'skillpie'}:${item?.normalizedName}`
      const seen = new Set(items.map(keyOf))
      return [...items, ...(Array.isArray(incoming) ? incoming : []).filter((item) => item && !seen.has(keyOf(item)) && seen.add(keyOf(item)))]
    }
    /** 卡片上的下载/点赞数:9.4k、4.2M 这种紧凑写法(一位小数,.0 省略),1000 以下原样。 */
    function compactStat(value) {
      const n = Math.max(0, Math.trunc(Number(value) || 0))
      const trim = (x) => x.toFixed(1).replace(/\.0$/, '')
      if (n < 1000) return String(n)
      if (n < 1e6) return `${trim(n / 1000)}k`
      if (n < 1e9) return `${trim(n / 1e6)}M`
      return `${trim(n / 1e9)}B`
    }

    function readFlow() {
      try {
        const raw = sessionStorage.getItem(STORAGE_FLOW)
        const value = raw ? JSON.parse(raw) : null
        if (!value || typeof value !== 'object') return null
        if (value.type === 'pair' && typeof value.code === 'string') return value
        if (value.type === 'pay' && typeof value.orderNo === 'string' && typeof value.mode === 'string') return value
      } catch { /* 隐私模式等情况 */ }
      return null
    }
    function writeFlow(value) {
      try {
        if (value) sessionStorage.setItem(STORAGE_FLOW, JSON.stringify(value))
        else sessionStorage.removeItem(STORAGE_FLOW)
      } catch { /* 存不了就不持久,本次挂载内照常工作 */ }
    }

    /** 已安装名单的 60s 缓存:斜杠候选要剔除已安装技能(它们已经在宿主「技能」组里)。 */
    let installedNamesPromise = null
    let installedNamesAt = 0
    function installedNames() {
      if (!installedNamesPromise || Date.now() - installedNamesAt > 60_000) {
        installedNamesAt = Date.now()
        installedNamesPromise = api('installed')
          .then((data) => (Array.isArray(data.skills) ? data.skills : []).map((skill) => skill.normalizedName).filter(Boolean))
          .catch(() => [])
      }
      return installedNamesPromise
    }

    /* ── 斜杠菜单 → 全局详情弹窗(shell.overlay)────────────────────────────
       菜单在对话页,插件 tab 的界面不在挂载状态,弹窗必须挂全局槽。
       目标技能放工厂闭包(overlayTarget),弹窗组件只订阅;同一时刻最多一个。 */
    let overlayTarget = null
    let starGuideOpen = false
    let starPromptSeenMemory = false
    let starGuideTimer = null
    const overlayListeners = new Set()
    const notifyOverlay = () => { for (const listener of [...overlayListeners]) { try { listener() } catch { /* 一个坏了不拖累别人 */ } } }
    const openSkillOverlay = (skill) => { overlayTarget = skill; notifyOverlay() }
    const closeSkillOverlay = () => { overlayTarget = null; notifyOverlay() }
    // Star 引导也走全局浮层:主面板和斜杠快捷弹窗里的安装都能弹出来
    const starPromptSeen = () => {
      if (starPromptSeenMemory) return true
      try { return localStorage.getItem(STORAGE_STAR_SEEN) === '1' } catch { return false }
    }
    const openStarGuide = () => {
      if (starGuideTimer) { clearTimeout(starGuideTimer); starGuideTimer = null }
      starPromptSeenMemory = true
      try { localStorage.setItem(STORAGE_STAR_SEEN, '1') } catch { /* 存不了就只记本次页面 */ }
      starGuideOpen = true
      notifyOverlay()
    }
    const closeStarGuide = () => { starGuideOpen = false; notifyOverlay() }
    // 安装前已有至少 1 个技能(不是首次安装)且没自动弹过 → 延迟 2 秒弹一次 Star 引导(先让用户看到安装成功)
    const STAR_GUIDE_DELAY_MS = 2000
    const maybeAutoOpenStarGuide = (result, installedCountBefore) => {
      if (result?.status !== 'installed' || installedCountBefore < 1 || starPromptSeen()) return
      if (starGuideTimer) clearTimeout(starGuideTimer)
      starGuideTimer = setTimeout(() => {
        starGuideTimer = null
        if (starPromptSeen() || starGuideOpen) return
        openStarGuide()
      }, STAR_GUIDE_DELAY_MS)
    }

    /** 调宿主 API:失败统一抛带 code 的 Error(NETWORK / UNAUTHORIZED / NEED_PURCHASE / DOWNLOAD_LIMITED …)。 */
    async function api(action, payload = {}, signal) {
      let response
      try {
        response = await fetch(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action,
            ...payload,
          }),
          signal,
        })
      } catch (error) {
        if (error?.name === 'AbortError') throw error
        const failure = new Error('network')
        failure.code = 'NETWORK'
        throw failure
      }
      let data = null
      try { data = await response.json() } catch { data = null }
      if (!response.ok || !data || typeof data !== 'object') {
        const failure = new Error(data?.error || `HTTP ${response.status}`)
        failure.code = data?.code || 'NETWORK'
        throw failure
      }
      if (!data.ok) {
        const failure = new Error(data.error || 'request failed')
        failure.code = data.code || 'INTERNAL'
        if (typeof data.balance === 'number') failure.balance = data.balance
        throw failure
      }
      return data
    }

    // ── 样式(只用主题 token)────────────────────────────────────────────────
    const STYLES = `
/* 面板外壳:页头(标题 + 账户区)固定一行,正文自己滚动(main 槽给的是整块内容区,宿主不代滚) */
.dsh-skillhub-page{height:100%;min-height:0;display:flex;flex-direction:column;box-sizing:border-box}
.dsh-skillhub-head{display:flex;align-items:center;gap:10px;padding:14px 20px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:0 0 auto}
[data-sidebar-drawer] .dsh-skillhub-head{padding-inline-start:max(20px, var(--dsh-frame-leading-clearance, 0px))}
.dsh-skillhub-head-mark{display:inline-flex;flex:none;color:var(--dsw-alias-state-business-primary)}
.dsh-skillhub-head-title{font-size:15px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-skillhub-head-subtitle{font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsh-skillhub-body{flex:1 1 auto;min-height:0;overflow:auto;padding:16px 20px 20px;display:flex;flex-direction:column}
.dsh-skillhub-body--fill{overflow:hidden}
.dsh-skillhub--fill{flex:1 1 auto;min-height:0;height:100%;display:flex;flex-direction:column}
.dsh-skillhub--fill>.dsh-skillhub-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;display:flex;flex-direction:column}
.dsh-skillhub{display:flex;flex-direction:column;gap:16px;min-width:0;container-type:inline-size}
.dsh-skillhub-sources{display:flex;flex-wrap:wrap;align-items:center;gap:14px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-source{display:inline-flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap}
.dsh-skillhub-source>input{width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.dsh-skillhub-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.dsh-skillhub-searchbox{position:relative;flex:1 1 220px;min-width:0;display:flex;align-items:center}
.dsh-skillhub-searchbox>svg{position:absolute;left:10px;pointer-events:none;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-search{flex:1;min-width:0;height:32px;box-sizing:border-box;padding:0 12px 0 32px;border-radius:var(--dsw-radius-sm);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;outline:none}
.dsh-skillhub-search::placeholder{color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-search:focus{border-color:var(--dsw-alias-state-business-primary)}
.dsh-skillhub-selectbox{position:relative;display:inline-flex;align-items:center;flex:none;max-width:100%}
.dsh-skillhub-selectbox>.dsh-skillhub-select-chevron{position:absolute;right:9px;pointer-events:none;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-select{height:28px;max-width:100%;box-sizing:border-box;padding:0 28px 0 10px;border-radius:var(--dsw-radius-sm);border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;outline:none;cursor:pointer;appearance:none;-webkit-appearance:none}
.dsh-skillhub-select:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-skillhub-select:focus-visible{border-color:var(--dsw-alias-state-business-primary)}
.dsh-skillhub-segment{display:inline-flex;padding:2px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover)}
.dsh-skillhub-pill{height:24px;padding:0 10px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:24px;cursor:pointer}
.dsh-skillhub-pill:hover{color:var(--dsw-alias-label-primary)}
.dsh-skillhub-pill[aria-pressed="true"]{background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary)}
/* 表单里的分段标签(定价「免费技能 / 付费技能」):两段等宽、文字居中,选中段浮起;宽度随文字,放进行里靠左 */
.dsh-skillhub-segtabs{display:flex;padding:2px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover)}
.dsh-skillhub-segtab{flex:1 0 auto;height:28px;padding:0 14px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:28px;text-align:center;white-space:nowrap;cursor:pointer}
.dsh-skillhub-segtab:hover{color:var(--dsw-alias-label-primary)}
.dsh-skillhub-segtab[aria-selected="true"]{background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font-weight:500}
.dsh-skillhub-segtab:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}
/* 分类平铺在工具条下一行:照宿主 Pill 的观感(圆角胶囊,选中态描边) */
.dsh-skillhub-categories{display:flex;align-items:center;gap:0;margin-top:-8px;min-width:0}
.dsh-skillhub-chip-all{flex:none}
.dsh-skillhub-chip-count{font-family:-apple-system,BlinkMacSystemFont,"Helvetica Neue",Helvetica,Arial,sans-serif}
/* 其余分类的横向滚动条:不换行,宽度不够时滑动;两侧留一点内边距,选中态的描边/悬停底色不被裁掉 */
.dsh-skillhub-category-scroll{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:0;overflow-x:auto;overflow-y:hidden;padding:2px;margin:-2px;scrollbar-width:none;overscroll-behavior-x:contain}
.dsh-skillhub-category-scroll::-webkit-scrollbar{display:none}
.dsh-skillhub-categories-end{margin-left:auto;display:flex;align-items:center;flex:none}
.dsh-skillhub-chip{display:inline-flex;align-items:center;gap:4px;flex:none;height:24px;padding:0 8px;white-space:nowrap;border:0;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;cursor:pointer}
.dsh-skillhub-chip:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-skillhub-chip[aria-pressed="true"]{background:var(--dsw-alias-button-ghost-active-fill,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-primary);box-shadow:inset 0 0 0 1px var(--dsw-alias-button-ghost-active-border,transparent)}
.dsh-skillhub-button{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 12px;border-radius:var(--dsw-radius-sm);border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}
.dsh-skillhub-button:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-skillhub-button:disabled{opacity:.55;cursor:default}
.dsh-skillhub-button-primary{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground)}
.dsh-skillhub-button-primary:hover{background:var(--dsw-alias-brand-primary);opacity:.9}
.dsh-skillhub-button-sm{height:26px;padding:0 10px;font-size:12px}
.dsh-skillhub-button-icon{width:30px;padding:0}
.dsh-skillhub-button-icon.dsh-skillhub-button-sm{width:26px}
/* 「我的发布」是开关按钮:打开时品牌色描边 + 文字,与右边实心的「发布技能」区分开 */
.dsh-skillhub-button[aria-pressed="true"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);font-weight:500}
.dsh-skillhub-spacer{flex:1 1 auto}
/* 账户区(「会员」「积分」「头像昵称」)放面板页头的右端(页头是 flex 行,margin-left:auto 靠右) */
.dsh-skillhub-account-bar{display:flex;align-items:center;gap:8px;min-width:0;margin-left:auto}
/* 账户区是两个各自带框的胶囊(「会员」「积分」一个框,头像昵称一个框),外层只是个不带框的行内容器 */
.dsh-skillhub-account{position:relative;display:inline-flex;align-items:center;gap:8px;max-width:100%}
.dsh-skillhub-account-trigger{display:inline-flex;align-items:center;gap:8px;max-width:100%;height:28px;padding:0 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer}
.dsh-skillhub-account-trigger:hover,.dsh-skillhub-account-trigger[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-skillhub-avatar{width:20px;height:20px;flex:none;border-radius:50%;object-fit:cover}
.dsh-skillhub-account-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-skillhub-account-chevron{flex:none;color:var(--dsw-alias-label-secondary);transition:transform .12s}
.dsh-skillhub-account-trigger[aria-expanded="true"] .dsh-skillhub-account-chevron{transform:rotate(180deg)}
/* 「会员」「积分」入口:照官网头部的两个胶囊(会员 = 琥珀色,积分 = 数字加粗)。琥珀取主题的 warn 系(浅色主题下
   是暖橙/淡杏底,深色主题自动跟随),与官网的会员色观感接近;数字部分用主文字色,不用主题强调色 */
.dsh-skillhub-wallet{display:inline-flex;align-items:center;gap:2px;flex:none;padding:2px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px}
.dsh-skillhub-wallet-btn{display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 7px;border:1px solid var(--dsw-alias-state-warn-label);border-radius:999px;background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-label);cursor:pointer;font:inherit;font-size:12px;line-height:1;transition:background .2s ease}
.dsh-skillhub-wallet-btn:hover{background:var(--dsw-alias-state-warn-secondary)}
/* 会员按钮高光掠过:周期性从左到右扫一道高光,深色主题改用亮琥珀;减少动态偏好下不播 */
.dsh-skillhub-wallet-btn--member{position:relative;overflow:hidden;background:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-static-neutral-00)}
.dsh-skillhub-wallet-btn--member:hover{background:var(--dsw-alias-state-warn-label);border-color:var(--dsw-alias-state-warn-label)}
.dsh-skillhub-wallet-btn--member::after{content:'';position:absolute;top:0;bottom:0;left:0;width:45%;pointer-events:none;background:linear-gradient(110deg,transparent 0%,color-mix(in srgb,var(--dsw-static-neutral-00) 75%,transparent) 50%,transparent 100%);transform:translateX(-140%) skewX(-20deg);animation:dsh-skillhub-wallet-sheen 4s ease-in-out infinite}
@media (prefers-reduced-motion:reduce){.dsh-skillhub-wallet-btn--member::after,.dsh-skillhub-member-buy::after{animation:none;display:none}}
@keyframes dsh-skillhub-wallet-sheen{0%,55%{transform:translateX(-140%) skewX(-20deg)}85%,100%{transform:translateX(320%) skewX(-20deg)}}
.dsh-skillhub-wallet-btn--points{border:0;background:transparent;color:var(--dsw-alias-label-primary);font-weight:600;cursor:default}
.dsh-skillhub-wallet-btn--points.dsh-skillhub-wallet-btn--live{cursor:pointer;transition:background .2s ease}
@media (hover:hover){.dsh-skillhub-wallet-btn--points.dsh-skillhub-wallet-btn--live:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.dsh-skillhub-wallet-icon{flex:none}
/* 「签到领积分」:照官网头部签到按钮(绿色日历图标 + 白底细绿边胶囊;外框与钱包胶囊一样高 28px) */
.dsh-skillhub-signin-btn{display:inline-flex;align-items:center;gap:4px;flex:none;height:28px;padding:0 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-success-primary) 30%,transparent);border-radius:999px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-state-success-primary);cursor:pointer;font:inherit;font-size:12px;line-height:1;transition:background .2s ease}
@media (hover:hover){.dsh-skillhub-signin-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}
.dsh-skillhub-signin-btn:disabled{cursor:default;opacity:.7}
.dsh-skillhub-signin-icon{flex:none}
/* GitHub Star 入口:放在签到按钮左边,点击先在插件内展示引导,不直接跳转 */
.dsh-skillhub-star-btn{display:inline-flex;align-items:center;gap:4px;flex:none;height:28px;padding:0 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);cursor:pointer;font:inherit;font-size:12px;line-height:1;transition:background .2s ease}
@media (hover:hover){.dsh-skillhub-star-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.dsh-skillhub-star-btn-icon{flex:none}
.dsh-skillhub-star-close{position:absolute;top:16px;right:16px;z-index:1;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:0;border-radius:50%;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);font:inherit;font-size:16px;line-height:1;cursor:pointer}
.dsh-skillhub-star-close:hover{background:var(--dsw-alias-interactive-bg-active)}
.dsh-skillhub-star-dialog{position:relative;width:min(440px,100%)}
.dsh-skillhub-star-dialog .dsh-skillhub-dialog-head{padding-right:56px}
.dsh-skillhub-star-lead{display:flex;align-items:flex-start;gap:12px;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary)}
.dsh-skillhub-star-badge{display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;flex:none;border-radius:12px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.dsh-skillhub-star-steps{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-star-step{display:flex;align-items:flex-start;gap:8px}
.dsh-skillhub-star-num{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;flex:none;border-radius:50%;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12px;font-weight:600;line-height:1}
.dsh-skillhub-star-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-star-go{text-decoration:none}
/* 充值 / 会员弹窗:档位卡(三列网格,窄屏单列)+ 付款页(二维码居中,金额与状态在右侧) */
.dsh-skillhub-tiers{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
@media (max-width:640px){.dsh-skillhub-tiers{grid-template-columns:1fr}}
.dsh-skillhub-tier{position:relative;display:flex;flex-direction:column;gap:6px;box-sizing:border-box;min-width:0;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer;transition:border-color .15s,background .15s}
.dsh-skillhub-tier:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dsh-skillhub-tier--active,.dsh-skillhub-tier--active:hover:not(:disabled){border-color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-state-business-tertiary)}
.dsh-skillhub-tier:disabled{cursor:not-allowed;opacity:.6}
.dsh-skillhub-tier-badge{position:absolute;top:-9px;right:10px;padding:1px 8px;border-radius:999px;background:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-brand-primary-invert);font-size:11px;line-height:16px}
.dsh-skillhub-tier-name{font-size:16px;line-height:22px;font-weight:600}
.dsh-skillhub-tier-name>small{margin-left:2px;font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-tier-priceline{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dsh-skillhub-tier-price{font-size:20px;line-height:26px;font-weight:600}
.dsh-skillhub-tier-price>small{margin-left:2px;font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-tier-original{font-size:12px;font-weight:400;color:var(--dsw-alias-label-tertiary);text-decoration:line-through}
.dsh-skillhub-tier-limited{margin-left:6px;padding:1px 6px;border-radius:8px;background:var(--dsw-alias-state-error-tertiary);color:var(--dsw-alias-state-error-primary);font-size:11px;line-height:16px;font-weight:600}
.dsh-skillhub-tier-benefits{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-tier-action{margin-top:auto;font-size:12px;line-height:18px;color:var(--dsw-alias-state-business-primary);font-weight:500}
.dsh-skillhub-tier-action--disabled{color:var(--dsw-alias-label-tertiary)}
/* 开通会员弹窗:照官网高级会员弹窗 —— 560px 白卡、居中标题(「高级」琥珀色)、普通会员灰卡、
 * 每档一张横向权益卡(左权益、右原价/限时价/开通按钮,选中档描边+淡底)、底部红色倒计时 */
.dsh-skillhub-dialog.dsh-skillhub-dialog--member{width:min(560px,100%);border-radius:16px}
.dsh-skillhub-member-close,.dsh-skillhub-recharge-close{position:absolute;top:16px;right:16px;z-index:1;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:0;border-radius:50%;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);font:inherit;font-size:16px;line-height:1;cursor:pointer}
.dsh-skillhub-member-close:hover,.dsh-skillhub-recharge-close:hover{background:var(--dsw-alias-interactive-bg-active)}
.dsh-skillhub-dialog-body.dsh-skillhub-member-body{gap:0;padding:24px;overflow-y:auto}
.dsh-skillhub-member-title{margin:0 0 8px;font-size:22px;line-height:30px;font-weight:700;text-align:center;color:var(--dsw-alias-label-primary)}
.dsh-skillhub-member-title-lead{color:var(--dsw-alias-state-warn-primary)}
.dsh-skillhub-member-subtitle{margin:0 0 12px;font-size:13px;line-height:20px;text-align:center;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-member-usage{margin:-8px 0 16px;font-size:12px;line-height:18px;text-align:center;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-member-usage--full{color:var(--dsw-alias-state-error-primary)}
.dsh-skillhub-member-current{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 16px;padding:10px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2);font-size:13px;line-height:20px}
.dsh-skillhub-member-current-name{display:inline-flex;align-items:center;gap:6px;font-weight:600}
.dsh-skillhub-member-current-date{color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-member-expired{color:var(--dsw-alias-state-error-primary)}
.dsh-skillhub-member-list{display:flex;flex-direction:column;gap:12px;margin-bottom:16px}
.dsh-skillhub-member-card{display:flex;align-items:center;gap:12px;box-sizing:border-box;padding:14px 16px;border:2px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-base);cursor:pointer;transition:border-color .2s,background .2s}
.dsh-skillhub-member-card:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dsh-skillhub-member-card--active{border-color:var(--dsh-skillhub-tier-color,var(--dsw-alias-border-l2));background:var(--dsh-skillhub-tier-bg,transparent)}
.dsh-skillhub-member-card--normal{margin-bottom:12px;padding:12px 16px;background:var(--dsw-alias-bg-layer-2);cursor:default}
.dsh-skillhub-member-card-main{flex:1;min-width:0}
.dsh-skillhub-member-card-head{display:flex;align-items:center;gap:8px}
.dsh-skillhub-member-crown-wrap{display:inline-flex;flex:none;color:var(--dsh-skillhub-tier-color,var(--dsw-alias-label-tertiary))}
.dsh-skillhub-member-card-name{font-size:15px;line-height:22px;font-weight:700;color:var(--dsh-skillhub-tier-color,var(--dsw-alias-label-secondary))}
.dsh-skillhub-member-card--normal .dsh-skillhub-member-card-name{color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-member-current-badge{flex:none;padding:1px 6px;border-radius:8px;background:var(--dsh-skillhub-tier-color,var(--dsw-alias-label-tertiary));color:var(--dsw-alias-label-primary-foreground);font-size:11px;line-height:16px}
.dsh-skillhub-member-benefit{display:flex;align-items:center;gap:4px;margin-top:2px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-member-benefit--off{color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-member-check{flex:none;color:var(--dsw-alias-state-success-primary)}
.dsh-skillhub-member-cross{flex:none;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-member-card-side{display:flex;flex:none;flex-direction:column;align-items:flex-end;gap:2px;text-align:right}
.dsh-skillhub-member-free{font-size:16px;line-height:24px;font-weight:700;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-member-original{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-member-original s{text-decoration:line-through}
.dsh-skillhub-member-price-line{display:flex;align-items:center;justify-content:flex-end;gap:6px}
.dsh-skillhub-member-limited{padding:1px 6px;border-radius:8px;background:var(--dsw-alias-state-error-tertiary);color:var(--dsw-alias-state-error-primary);font-size:11px;line-height:16px;font-weight:600}
.dsh-skillhub-member-price{font-size:18px;line-height:24px;font-weight:700;color:var(--dsw-alias-label-primary)}
.dsh-skillhub-member-price>small{font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-member-buy{position:relative;overflow:hidden;margin-top:6px;padding:6px 14px;border:0;border-radius:8px;background:var(--dsh-skillhub-tier-fill,var(--dsw-alias-brand-primary));color:var(--dsw-alias-label-primary-foreground);font:inherit;font-size:13px;line-height:18px;font-weight:600;cursor:pointer;white-space:nowrap}
.dsh-skillhub-member-buy::after{content:'';position:absolute;top:0;bottom:0;left:0;width:45%;pointer-events:none;background:linear-gradient(110deg,transparent 0%,color-mix(in srgb,var(--dsw-static-neutral-00) 75%,transparent) 50%,transparent 100%);transform:translateX(-140%) skewX(-20deg);animation:dsh-skillhub-wallet-sheen 4s ease-in-out infinite}
.dsh-skillhub-member-buy:hover:not(:disabled){opacity:.9}
.dsh-skillhub-member-buy:disabled{cursor:not-allowed;opacity:.55}
.dsh-skillhub-pay-limit{margin:0 0 12px;padding:8px 12px;border-radius:8px;background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-label);font-size:12px;line-height:18px;text-align:center;font-weight:600}
.dsh-skillhub-member-countdown{margin-bottom:2px;font-size:13px;line-height:20px;font-weight:600;text-align:center;color:var(--dsw-alias-state-error-primary)}
.dsh-skillhub-member-tier--normal{--dsh-skillhub-tier-color:var(--dsw-alias-label-tertiary);--dsh-skillhub-tier-bg:transparent;--dsh-skillhub-tier-fill:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-member-tier--gold{--dsh-skillhub-tier-color:var(--dsw-alias-state-warn-label);--dsh-skillhub-tier-bg:var(--dsw-alias-state-warn-tertiary);--dsh-skillhub-tier-fill:var(--dsw-alias-state-warn-label)}
.dsh-skillhub-member-tier--platinum{--dsh-skillhub-tier-color:var(--dsw-alias-label-secondary);--dsh-skillhub-tier-bg:color-mix(in srgb,var(--dsw-alias-label-secondary) 12%,transparent);--dsh-skillhub-tier-fill:var(--dsw-alias-label-secondary)}
.dsh-skillhub-member-tier--diamond{--dsh-skillhub-tier-color:var(--dsw-alias-state-business-primary);--dsh-skillhub-tier-bg:var(--dsw-alias-state-business-tertiary);--dsh-skillhub-tier-fill:var(--dsw-alias-state-business-primary)}
@media (max-width:480px){.dsh-skillhub-member-card{flex-wrap:wrap}.dsh-skillhub-member-card-side{margin-left:auto}}

/* 积分充值弹窗:照官网充值弹窗(不要「派点付」)—— 550px、居中标题「积分」琥珀色、当前积分渐变胶囊、
 * 3 列档位卡(赠积分橙标/角标红标/选中蓝框打勾/底部性价比进度条)、应付金额与「获得 N 积分」支付卡、底部三项保障 */
.dsh-skillhub-dialog.dsh-skillhub-dialog--recharge{width:min(550px,100%);border-radius:16px;background:linear-gradient(180deg,var(--dsw-alias-bg-layer-2),var(--dsw-alias-bg-overlay))}
.dsh-skillhub-dialog-body.dsh-skillhub-recharge-body{gap:0;padding:24px 24px 18px;overflow-y:auto}
.dsh-skillhub-recharge-title{margin:0 0 16px;font-size:24px;line-height:32px;font-weight:700;text-align:center;color:var(--dsw-alias-label-primary)}
.dsh-skillhub-recharge-title-lead{color:var(--dsw-alias-state-warn-primary)}
.dsh-skillhub-recharge-balance{display:flex;align-items:center;justify-content:center;gap:8px;width:fit-content;margin:0 auto 20px;padding:8px 16px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-success-primary) 28%,transparent);border-radius:20px;background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent),color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent))}
.dsh-skillhub-recharge-balance-label{font-size:14px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-recharge-balance-value{font-size:20px;line-height:26px;font-weight:700;color:var(--dsw-alias-state-warn-primary);font-variant-numeric:tabular-nums}
.dsh-skillhub-recharge-point-icon{display:inline-flex;align-items:center;justify-content:center;flex:none}
.dsh-skillhub-recharge-point-icon>svg{width:100%;height:100%}
.dsh-skillhub-recharge-point-icon--lg{width:24px;height:24px}
.dsh-skillhub-recharge-point-icon--md{width:24px;height:24px}
.dsh-skillhub-recharge-point-icon--sm{width:16px;height:16px}
.dsh-skillhub-recharge-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-bottom:20px}
.dsh-skillhub-recharge-pkg{position:relative;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;padding:32px 12px 20px;border:2px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-base);cursor:pointer;transition:border-color .2s,background .2s,box-shadow .2s;outline:none;overflow:hidden}
.dsh-skillhub-recharge-pkg:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,var(--dsw-alias-border-l2))}
.dsh-skillhub-recharge-pkg:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dsh-skillhub-recharge-pkg--selected{border-color:var(--dsw-alias-state-business-primary);background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,var(--dsw-alias-bg-base)),var(--dsw-alias-bg-base));box-shadow:0 4px 14px color-mix(in srgb,var(--dsw-alias-state-business-primary) 16%,transparent)}
.dsh-skillhub-recharge-pkg-badge{position:absolute;top:8px;padding:1px 7px;border-radius:8px;color:white;font-size:11px;line-height:16px;font-weight:600;white-space:nowrap}
.dsh-skillhub-recharge-pkg-badge--bonus{left:8px;background:linear-gradient(135deg,var(--dsw-alias-state-warn-label),var(--dsw-alias-state-warn-primary))}
.dsh-skillhub-recharge-pkg-badge--badge{right:8px;background:linear-gradient(135deg,var(--dsw-alias-state-error-primary),color-mix(in srgb,var(--dsw-alias-state-error-primary) 78%,black))}
.dsh-skillhub-recharge-pkg-check{position:absolute;top:8px;right:8px;z-index:1;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:50%;background:var(--dsw-alias-state-business-primary);color:white}
.dsh-skillhub-recharge-pkg-check>svg{width:12px;height:12px;color:white}
.dsh-skillhub-recharge-pkg-points{display:inline-flex;align-items:center;gap:4px;font-size:22px;line-height:28px;font-weight:700;color:var(--dsw-alias-state-warn-primary);font-variant-numeric:tabular-nums}
.dsh-skillhub-recharge-pkg-price{margin-top:4px;font-size:16px;line-height:22px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dsh-skillhub-recharge-pkg-bar{position:relative;display:block;width:100%;height:6px;margin-top:14px;border-radius:3px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden}
.dsh-skillhub-recharge-pkg-bar-fill{display:block;height:100%;border-radius:3px;background:linear-gradient(90deg,var(--dsw-alias-state-success-primary),var(--dsw-alias-state-business-primary))}
.dsh-skillhub-recharge-paycard{box-sizing:border-box;padding:14px 18px 12px;border:2px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-base)}
.dsh-skillhub-recharge-due-row{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:10px}
.dsh-skillhub-recharge-due-label{font-size:13px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-recharge-due{margin-top:2px;font-size:32px;line-height:38px;font-weight:700;color:var(--dsw-alias-state-error-primary);font-variant-numeric:tabular-nums}
.dsh-skillhub-recharge-due>span{margin-right:2px;font-size:18px;font-weight:600}
.dsh-skillhub-recharge-gain-wrap{display:flex;flex-direction:column;align-items:flex-end;gap:4px;padding-top:2px}
.dsh-skillhub-recharge-gain{display:inline-flex;align-items:center;gap:4px;padding:5px 10px;border-radius:8px;background:var(--dsw-alias-state-business-tertiary);color:var(--dsw-alias-state-business-primary);font-size:13px;line-height:18px;font-weight:600;white-space:nowrap}
.dsh-skillhub-recharge-bonus-note{font-size:12px;line-height:17px;color:var(--dsw-alias-state-warn-label)}
.dsh-skillhub-recharge-pay-btn{display:flex;align-items:center;justify-content:center;gap:6px;width:100%;padding:12px 20px;border:0;border-radius:10px;background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 82%,white),var(--dsw-alias-state-business-primary));color:white;font:inherit;font-size:16px;line-height:22px;font-weight:700;cursor:pointer;box-shadow:0 4px 12px color-mix(in srgb,var(--dsw-alias-state-business-primary) 28%,transparent)}
.dsh-skillhub-recharge-pay-btn:hover:not(:disabled){filter:brightness(1.06)}
.dsh-skillhub-recharge-pay-btn:disabled{cursor:not-allowed;opacity:.6}
.dsh-skillhub-recharge-auto{display:flex;align-items:center;justify-content:center;gap:5px;margin-top:10px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-recharge-info-icon{flex:none}
.dsh-skillhub-recharge-assurance{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:8px 24px;margin-top:16px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-recharge-assurance-item{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.dsh-skillhub-recharge-assurance-icon{flex:none;color:var(--dsw-alias-state-business-primary)}
.dsh-skillhub-recharge-loading{display:flex;align-items:center;justify-content:center;gap:8px;margin:24px 0;text-align:center}
@media (max-width:480px){.dsh-skillhub-recharge-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
/* 付款页照官网 pay 页的版式:单列居中 —— 标题 → 大号金额 → 二维码白卡片 → 扫码提示 → 状态;
 * 订单号/有效期收成一行小字,操作只留「暂不支付(保留订单)」与次要的「取消订单」 */
.dsh-skillhub-pay{display:flex;gap:24px;align-items:stretch}
@media (max-width:560px){.dsh-skillhub-pay{flex-direction:column;align-items:center}}
/* 右栏照官网 pay 页的层级:标题 → 大号金额 → 说明 → 状态 → 操作;文字居左(用户反馈居中不好看),整栏垂直居中于左栏二维码 */
.dsh-skillhub-pay-meta{display:flex;flex-direction:column;align-items:flex-start;justify-content:center;gap:0;flex:1;min-width:0;text-align:left;padding:0 8px}
.dsh-skillhub-pay-amount{font-size:32px;line-height:40px;font-weight:600;letter-spacing:-.01em;margin:2px 0 2px}
.dsh-skillhub-pay-gain{margin:0 0 16px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
/* 网关给的是 SVG(viewBox 0 0 132 132 = 33 个模块 × 4 单位,**不带静区**):显示尺寸取 33 的整数倍,模块才落在整像素上;
 * 静区由白卡片的 padding 提供(官网 .qr 220 = 16 边 + 188 图,这里 16 + 198,每模块 6px) */
.dsh-skillhub-pay-qr{flex:none;box-sizing:border-box;padding:16px;display:flex;align-items:center;justify-content:center;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg,12px);box-shadow:0 6px 24px rgba(31,35,41,.06)}
.dsh-skillhub-pay-qr-img{display:block;width:198px;height:198px;image-rendering:crisp-edges}
.dsh-skillhub-pay-qr-fallback{width:198px;padding:12px;box-sizing:border-box;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);text-align:center}
.dsh-skillhub-pay-scan{margin:0 0 2px;font-size:16px;line-height:24px;font-weight:600}
.dsh-skillhub-pay-status{display:flex;align-items:center;justify-content:flex-start;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-pay-order{margin-top:10px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);word-break:break-all}
.dsh-skillhub-pay-actions{display:flex;flex-wrap:wrap;justify-content:flex-start;gap:8px;margin-top:12px}
.dsh-skillhub-pay-actions .dsh-skillhub-button{border:0;background:transparent;color:var(--dsw-alias-label-secondary);height:28px;padding:0 10px}
.dsh-skillhub-pay-actions .dsh-skillhub-button:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
/* 下拉菜单照宿主 Menu 的观感:半透明面 + 毛玻璃 + 发丝描边投影(深色主题描边用 l3) */
.dsh-skillhub-menu{position:absolute;top:calc(100% + 6px);right:0;z-index:100;min-width:144px;padding:4px;display:flex;flex-direction:column;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-overlay));backdrop-filter:var(--dsw-menu-backdrop-filter,none);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent,0 0 0 .5px var(--dsw-alias-border-l1),0 4px 16px rgba(0,0,0,.08))}
body[data-ds-dark-theme] .dsh-skillhub-menu{--dsw-elevation-stroke-color:var(--dsw-alias-border-l3)}
.dsh-skillhub-menu-item{display:flex;align-items:center;gap:6px;width:100%;min-height:34px;padding:6px 8px;border:0;border-radius:var(--dsw-radius-md);background:transparent;cursor:pointer;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);text-align:left}
@media (hover:hover){.dsh-skillhub-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.dsh-skillhub-strip{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin:0;padding:10px 12px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-state-business-tertiary);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-strip-warn{background:var(--dsw-alias-state-warn-tertiary)}
.dsh-skillhub-strip-error{background:var(--dsw-alias-state-error-secondary);color:var(--dsw-alias-state-error-primary)}
.dsh-skillhub-strip-success{background:var(--dsw-alias-state-success-tertiary);color:var(--dsw-alias-state-success-primary)}
.dsh-skillhub-strip-text{flex:1 1 240px;min-width:0;overflow-wrap:anywhere}
.dsh-skillhub-link{background:none;border:0;padding:0;color:var(--dsw-alias-state-business-primary);font:inherit;font-size:12px;text-decoration:none;cursor:pointer;white-space:nowrap}
.dsh-skillhub-link:hover{text-decoration:underline}
.dsh-skillhub-link-strong{font-weight:500}
/* 主列表两列卡片(与「最近收录」小卡同观感:描边 + 一层底色);窄栏单列 */
.dsh-skillhub-cards{box-sizing:border-box;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:0;padding:0;list-style:none}
@container (max-width:900px){.dsh-skillhub-cards{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container (max-width:640px){.dsh-skillhub-cards{grid-template-columns:1fr}}
.dsh-skillhub-card{position:relative;box-sizing:border-box;display:flex;flex-direction:column;align-items:stretch;gap:6px;min-width:0;margin:0;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1)}
.dsh-skillhub-card:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-skillhub-card-main{display:flex;flex:1;flex-direction:column;gap:6px;min-width:0}
.dsh-skillhub-card-title{display:flex;align-items:center;gap:8px;min-width:0}
.dsh-skillhub-card-lead{display:flex;flex:1;flex-wrap:nowrap;align-items:center;gap:8px;min-width:0}
.dsh-skillhub-card-title>.dsh-skillhub-card-end{margin-top:0}
.dsh-skillhub-card-title>.dsh-skillhub-card-end .dsh-skillhub-tag{margin-top:0}
/* 名字拿标题行的剩余宽度(与已购标签、操作按钮同行),超长省略 */
.dsh-skillhub-card-name{min-width:0;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
/* 卡内所有文字单行省略(标题名、调用标签、作者名、简介两行),互不挤压、不换行 */
.dsh-skillhub-card-name{padding:0;border:0;background:none;font:inherit;font-size:14px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary);cursor:pointer;text-align:left;overflow-wrap:anywhere}
.dsh-skillhub-card-name::after{content:'';position:absolute;inset:0;border-radius:var(--dsw-radius-xl)}
.dsh-skillhub-card-name:focus-visible{outline:none}
.dsh-skillhub-card-name:focus-visible::after{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.dsh-skillhub-desc{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;font-size:13px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
/* 技能 / 插件 Segmented:与搜索框同高,放在搜索组件左边 */
.dsh-skillhub-source-switch{flex:none}
.dsh-skillhub-source-switch .dsh-skillhub-segtab{flex:0 0 auto;height:28px;line-height:28px;padding:0 12px;font-size:13px}
/* 插件卡:图标 + 标题,下一行包名;元信息与简介沿用技能卡样式 */
.dsh-skillhub-plugin-card .dsh-skillhub-card-lead{gap:8px}
.dsh-skillhub-plugin-icon{flex:none;width:22px;height:22px;border-radius:6px;object-fit:contain;background:var(--dsw-alias-bg-layer-2)}
.dsh-skillhub-plugin-icon-fallback{display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2)}
.dsh-skillhub-plugin-icon-fallback>svg{width:14px;height:14px}
.dsh-skillhub-plugin-install{flex:none;height:24px;padding:0 9px;font-size:12px}
.dsh-skillhub-plugin-name{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
/* 插件 / 技能详情弹窗:统一 720 宽并限制最大高度,README 与 SKILL.md 跟着弹窗整体滚动 */
.dsh-skillhub-dialog.dsh-skillhub-plugin-dialog,.dsh-skillhub-dialog.dsh-skillhub-skill-dialog{--dsh-skillhub-detail-w:min(720px,calc(100vw - 48px));width:var(--dsh-skillhub-detail-w);max-height:min(calc(var(--dsh-skillhub-detail-w) * 4 / 3),calc(100vh - 48px))}
.dsh-skillhub-plugin-detail-icon{flex:none;width:32px;height:32px;border-radius:8px;object-fit:contain;background:var(--dsw-alias-bg-layer-2)}
.dsh-skillhub-plugin-detail-icon.dsh-skillhub-plugin-icon-fallback>svg{width:18px;height:18px}
.dsh-skillhub-dialog-head>.dsh-skillhub-tag{flex:none}
.dsh-skillhub-plugin-dialog .dsh-skillhub-dialog-body,.dsh-skillhub-skill-dialog .dsh-skillhub-dialog-body{gap:12px}
.dsh-skillhub-plugin-dialog .dsh-skillhub-doc{max-height:none;overflow:visible}
.dsh-skillhub-skill-dialog .dsh-skillhub-doc{max-height:none;overflow:visible}
.dsh-skillhub-plugin-screenshots{display:flex;flex-direction:column;gap:8px}
.dsh-skillhub-plugin-screenshots-title{margin:0;font-size:13px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-primary)}
.dsh-skillhub-plugin-screenshot-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px}
.dsh-skillhub-plugin-screenshot{display:block;width:100%;height:160px;object-fit:cover;object-position:top;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);cursor:pointer}
.dsh-skillhub-markdown{font-size:13px;line-height:21px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-skillhub-markdown>:first-child{margin-top:0}
.dsh-skillhub-markdown>:last-child{margin-bottom:0}
.dsh-skillhub-markdown-h1,.dsh-skillhub-markdown-h2,.dsh-skillhub-markdown-h3,.dsh-skillhub-markdown-h4,.dsh-skillhub-markdown-h5,.dsh-skillhub-markdown-h6{margin:16px 0 8px;color:var(--dsw-alias-label-primary);font-weight:600;line-height:1.35}
.dsh-skillhub-markdown-h1{font-size:20px;padding-bottom:6px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.dsh-skillhub-markdown-h2{font-size:17px}
.dsh-skillhub-markdown-h3{font-size:15px}
.dsh-skillhub-markdown-h4,.dsh-skillhub-markdown-h5,.dsh-skillhub-markdown-h6{font-size:14px}
.dsh-skillhub-markdown-p{margin:8px 0;white-space:pre-wrap}
.dsh-skillhub-markdown-list{margin:8px 0;padding-left:20px;display:flex;flex-direction:column;gap:4px}
.dsh-skillhub-markdown-list li{padding-left:2px}
.dsh-skillhub-markdown code{padding:1px 4px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;color:var(--dsw-alias-label-primary)}
.dsh-skillhub-markdown-pre{margin:10px 0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);overflow-x:auto;white-space:pre}
.dsh-skillhub-markdown-pre code{padding:0;background:none;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-markdown a{color:var(--dsw-alias-state-business-primary);text-decoration:none}
.dsh-skillhub-markdown a:hover{text-decoration:underline}
.dsh-skillhub-markdown-image{display:block;max-width:100%;height:auto;margin:10px 0;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md)}
.dsh-skillhub-markdown-image-inline{display:inline-block;max-width:100%;height:auto;margin:2px 4px 2px 0;border:0;border-radius:0;vertical-align:middle}
.dsh-skillhub-markdown-image-alt{display:block;margin:8px 0;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-markdown-image-alt-inline{display:inline;margin:0 4px 0 0}
.dsh-skillhub-markdown-mermaid{margin:10px 0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);overflow-x:auto;text-align:center}
.dsh-skillhub-markdown-mermaid svg{max-width:100%;height:auto}
.dsh-skillhub-markdown-mermaid-img{margin:10px auto}
.dsh-skillhub-markdown-note{margin:8px 0;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-markdown details{margin:8px 0;padding:8px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1)}
.dsh-skillhub-markdown summary{cursor:pointer;color:var(--dsw-alias-label-primary);font-weight:500}
.dsh-skillhub-markdown figure{margin:10px 0}
.dsh-skillhub-markdown figcaption{margin-top:4px;font-size:12px;color:var(--dsw-alias-label-tertiary);text-align:center}
.dsh-skillhub-markdown kbd{padding:1px 5px;border:1px solid var(--dsw-alias-border-l2);border-radius:4px;background:var(--dsw-alias-bg-layer-2);font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px}
.dsh-skillhub-markdown mark{padding:0 2px;border-radius:2px;background:var(--dsw-alias-state-warn-tertiary);color:inherit}
.dsh-skillhub-markdown center{display:block;text-align:center}
.dsh-skillhub-markdown img{max-width:100%;height:auto}
.dsh-skillhub-markdown-quote{margin:10px 0;padding:4px 12px;border-left:3px solid var(--dsw-alias-border-l2);border-radius:0 var(--dsw-radius-sm) var(--dsw-radius-sm) 0;background:var(--dsw-alias-bg-layer-1)}
.dsh-skillhub-markdown-quote .dsh-skillhub-markdown-p{margin:4px 0}
.dsh-skillhub-markdown-hr{margin:14px 0;border:0;border-top:1px solid var(--dsw-alias-border-l2)}
.dsh-skillhub-markdown-table-wrap{margin:10px 0;overflow-x:auto}
.dsh-skillhub-markdown-table{width:100%;border-collapse:collapse;font-size:12px;line-height:18px}
.dsh-skillhub-markdown-table th,.dsh-skillhub-markdown-table td{padding:6px 8px;border:1px solid var(--dsw-alias-border-l2);text-align:left;vertical-align:top}
.dsh-skillhub-markdown-table th{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-weight:500}
.dsh-skillhub-plugin-package{display:flex;align-items:center;gap:8px;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-plugin-package-label{flex:none;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-plugin-package .dsh-skillhub-invoke{height:22px;font-size:12px}
.dsh-skillhub-meta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-skillhub-card-end{position:relative;z-index:1;display:inline-flex;flex:none;align-items:center;gap:8px}
.dsh-skillhub-tag{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:5px;font-size:11px;line-height:18px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsh-skillhub-tag-paid{background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-label)}
.dsh-skillhub-tag-done{background:var(--dsw-alias-state-success-tertiary);color:var(--dsw-alias-state-success-primary)}
.dsh-skillhub-tag-feature{background:var(--dsw-alias-state-business-tertiary);color:var(--dsw-alias-state-business-primary)}
/* 调用标签(/skillpie)、作者头像、带标签的一行元信息 */
.dsh-skillhub-invoke{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:5px;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px;line-height:18px;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-2);white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.dsh-skillhub-meta-row{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-card .dsh-skillhub-meta-row,.dsh-skillhub-rail-card .dsh-skillhub-meta-row{flex-wrap:nowrap;gap:6px}
.dsh-skillhub-card .dsh-skillhub-meta-row>.dsh-skillhub-tag,.dsh-skillhub-rail-card .dsh-skillhub-meta-row>.dsh-skillhub-tag{flex:none}
.dsh-skillhub-card .dsh-skillhub-meta-row>.dsh-skillhub-stats,.dsh-skillhub-rail-card .dsh-skillhub-meta-row>.dsh-skillhub-stats{flex:none}
.dsh-skillhub-stats{display:inline-flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}
.dsh-skillhub-meta-sep{color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-author{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%}
.dsh-skillhub-avatar{flex:none;width:16px;height:16px;border-radius:50%;object-fit:cover;background:var(--dsw-alias-bg-layer-2)}
.dsh-skillhub-avatar-fallback{display:inline-flex;align-items:center;justify-content:center;font-size:10px;line-height:1;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-3)}
.dsh-skillhub-author-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-skillhub-button-danger{color:var(--dsw-alias-state-error-primary)}
.dsh-skillhub-button-danger:hover{background:var(--dsw-alias-state-error-tertiary)}
.dsh-skillhub-flip{display:inline-flex;transform:scaleX(-1)}
/* 「最近收录」:横向滚动,一屏三张,滚到末尾自动取下一页 */
.dsh-skillhub-latest{display:flex;flex-direction:column;gap:8px}
.dsh-skillhub-rail-head{display:flex;align-items:center;gap:8px}
.dsh-skillhub-rail{display:flex;gap:12px;margin:-2px -2px 0;padding:2px 2px 8px;overflow-x:auto;overscroll-behavior-x:contain;scroll-snap-type:x proximity;scrollbar-width:thin;scrollbar-color:var(--dsw-alias-border-l3) transparent;container-type:inline-size;list-style:none}
.dsh-skillhub-rail:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.dsh-skillhub-rail-card{position:relative;box-sizing:border-box;flex:0 0 calc((100% - 24px) / 3);min-width:0;display:flex;flex-direction:column;gap:6px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);scroll-snap-align:start}
@container (max-width:760px){.dsh-skillhub-rail-card{flex-basis:calc((100% - 12px) / 2)}}
@container (max-width:520px){.dsh-skillhub-rail-card{flex-basis:100%}}
/* 小卡:标题行按钮与名字精确垂直居中;其余(单行省略、小字行不换行、简介两行)与主列表卡共用上面的规则 */
.dsh-skillhub-rail-card .dsh-skillhub-card-title{align-items:center}
.dsh-skillhub-rail-card .dsh-skillhub-card-title>.dsh-skillhub-card-end{margin-top:0}
.dsh-skillhub-rail-card .dsh-skillhub-card-title>.dsh-skillhub-card-end .dsh-skillhub-tag{margin-top:0}
.dsh-skillhub-rail-card .dsh-skillhub-card-lead{flex-wrap:nowrap}
.dsh-skillhub-card .dsh-skillhub-desc,.dsh-skillhub-rail-card .dsh-skillhub-desc{min-height:36px}
.dsh-skillhub-muted{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-state{display:flex;flex-direction:column;align-items:center;gap:8px;padding:48px 0;text-align:center}
.dsh-skillhub-state-title{margin:0;font-size:14px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}
.dsh-skillhub-spinner{flex:none;width:14px;height:14px;border-radius:50%;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-state-business-primary);animation:dsh-skillhub-spin .8s linear infinite}
@keyframes dsh-skillhub-spin{to{transform:rotate(360deg)}}
.dsh-skillhub-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.dsh-skillhub-title{margin:0;font-size:16px;line-height:24px;font-weight:600;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.dsh-skillhub-paragraph{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere}
.dsh-skillhub-doc{margin:0;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);font:12px/18px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere;max-height:520px;overflow:auto}
.dsh-skillhub-section-title{margin:0;font-size:14px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}
/* 精选技能标题:与「最近收录」标题→卡片边框 11px 对齐(section 顶贴标题,间距由标题 margin-bottom 给) */
.dsh-skillhub-featured-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:11px}
.dsh-skillhub-section{display:flex;flex-direction:column;gap:8px}
.dsh-skillhub-sentinel{height:1px}
.dsh-skillhub-list-head{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-list-foot{display:flex;justify-content:center;align-items:center;gap:8px;padding:16px 0 8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-facts{display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 12px;margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-facts dt{color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-facts dd{margin:0;overflow-wrap:anywhere}
.dsh-skillhub-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.dsh-skillhub-overlay{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;background:color-mix(in srgb,var(--dsw-alias-label-primary) 32%,transparent)}
.dsh-skillhub-dialog{display:flex;flex-direction:column;width:min(680px,100%);max-height:100%;box-sizing:border-box;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-xl);box-shadow:var(--dsw-elevation-prominent,0 18px 48px rgba(0,0,0,.24));outline:none}
.dsh-skillhub-dialog-head{display:flex;align-items:center;gap:12px;padding:14px 16px 10px 20px}
.dsh-skillhub-dialog-title{flex:1;min-width:0;margin:0;font-size:16px;line-height:24px;font-weight:600}
.dsh-skillhub-dialog-step{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-dialog-body{flex:1;min-height:0;overflow-y:auto;padding:4px 20px 16px;display:flex;flex-direction:column;gap:10px}
.dsh-skillhub-dialog-search{flex:0 0 auto}
/* 定价一行:分段标签靠左定宽,价格框 + 提示靠右;窗口窄放不下时提示折到下一行 */
.dsh-skillhub-pricing{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px}
.dsh-skillhub-pricing>.dsh-skillhub-segtabs{flex:0 0 auto}
.dsh-skillhub-pricebox{display:flex;flex:1 1 0;min-width:0;align-items:center;gap:8px}
.dsh-skillhub-pricebox>.dsh-skillhub-input{flex:0 0 160px;width:160px}
.dsh-skillhub-price-hint{flex:1 1 auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-skillhub-price-unit{font-size:13px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-dialog-select{flex:0 0 auto;display:flex;flex-direction:column;gap:10px}
.dsh-skillhub-dialog-foot{position:relative;display:flex;align-items:center;gap:8px;padding:12px 20px 16px;border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-skillhub-publish-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}
.dsh-skillhub-publish-row{display:flex;align-items:center;gap:12px;width:100%;box-sizing:border-box;padding:8px 10px;border:0;border-radius:var(--dsw-radius-lg);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.dsh-skillhub-publish-row:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dsh-skillhub-publish-row:disabled{cursor:default;opacity:.72}
.dsh-skillhub-publish-main{display:flex;flex:1;flex-direction:column;gap:2px;min-width:0}
.dsh-skillhub-publish-name{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:14px;line-height:20px;font-weight:500}
.dsh-skillhub-publish-desc{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-skillhub-publish-status{display:inline-flex;align-items:center;gap:6px;flex:none;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-field{display:flex;flex-direction:column;gap:6px}
.dsh-skillhub-field-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-field-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-input,.dsh-skillhub-textarea{box-sizing:border-box;width:100%;padding:6px 10px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:18px;outline:none}
.dsh-skillhub-textarea{resize:vertical;min-height:66px}
.dsh-skillhub-input:focus,.dsh-skillhub-textarea:focus{border-color:var(--dsw-alias-state-business-primary)}
.dsh-skillhub-selectbox-field{width:100%}
.dsh-skillhub-selectbox-field>.dsh-skillhub-select{width:100%;height:30px;border-color:var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1)}
.dsh-skillhub-error{font-size:13px;line-height:20px;color:var(--dsw-alias-state-error-primary)}
.dsh-skillhub-pay-limited{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);white-space:nowrap;font-size:13px;line-height:18px;font-weight:600;color:var(--dsw-alias-state-error-primary)}
.dsh-skillhub-dialog--sm{width:min(440px,100%)}
.dsh-skillhub-login{width:min(460px,100%)}
.dsh-skillhub-login-tabs{display:inline-flex;align-self:flex-start;gap:2px;padding:2px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2)}
.dsh-skillhub-login-tab{height:28px;padding:0 14px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;cursor:pointer}
.dsh-skillhub-login-tab[aria-selected="true"]{background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:0 0 0 1px var(--dsw-alias-border-l1)}
.dsh-skillhub-login-panel{display:flex;flex-direction:column;gap:10px}
.dsh-skillhub-login-lead{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-login-signed{display:flex;align-items:center;gap:8px;font-size:13px;line-height:20px;font-weight:500;min-width:0;color:var(--dsw-alias-label-primary)}
.dsh-skillhub-login-signed>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-skillhub-login-row{display:flex;align-items:center;gap:8px}
.dsh-skillhub-login-row>.dsh-skillhub-input{flex:1 1 auto;min-width:0}
.dsh-skillhub-login-row>.dsh-skillhub-button{flex:none}
.dsh-skillhub-login-actions{display:flex;justify-content:flex-end;align-items:center;gap:8px;margin-top:2px}
.dsh-skillhub-login-token-toggle{align-self:flex-start;border:0;padding:0;background:transparent;color:var(--dsw-alias-state-business-primary);font:inherit;font-size:12px;line-height:18px;cursor:pointer}
.dsh-skillhub-login-token-toggle:hover{text-decoration:underline}
.dsh-skillhub-hub-chip-tag{font-size:10px;line-height:14px;padding:1px 4px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary)}
.dsh-skillhub-quick-desc{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);white-space:pre-line}
.dsh-skillhub-buy{display:flex;flex-direction:column;gap:12px}
.dsh-skillhub-buy-card{display:flex;flex-direction:column;gap:8px;box-sizing:border-box;padding:14px 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
.dsh-skillhub-buy-row{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.dsh-skillhub-buy-value{display:inline-flex;align-items:center;gap:6px;min-width:0;font-size:14px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}
.dsh-skillhub-buy-value>svg{flex:none}
.dsh-skillhub-buy-cost{font-size:16px;font-weight:600}
.dsh-skillhub-buy-divider{height:1px;margin:2px 0;background:var(--dsw-alias-border-l1)}
.dsh-skillhub-buy-wallet{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-state-success-tertiary);color:var(--dsw-alias-label-primary)}
.dsh-skillhub-buy-wallet--short{background:var(--dsw-alias-state-error-tertiary)}
.dsh-skillhub-buy-member{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;padding:10px 12px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-label);font-size:13px;line-height:18px}
.dsh-skillhub-buy-member>.dsh-skillhub-button{border:0;background:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-brand-primary-invert)}
.dsh-skillhub-buy-member>.dsh-skillhub-button:hover:not(:disabled){background:var(--dsw-alias-state-warn-secondary)}
.dsh-skillhub-dialog-done{display:flex;flex-direction:column;gap:8px;padding:8px 0 16px;font-size:14px;line-height:22px;color:var(--dsw-alias-label-secondary)}
`
    function installStyles(doc) {
      if (doc.getElementById('dsh-skillmaket-style')) return () => {}
      const element = doc.createElement('style')
      element.id = 'dsh-skillmaket-style'
      element.textContent = STYLES
      doc.head.appendChild(element)
      return () => element.remove()
    }

    const ICON_SEARCH = h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'aria-hidden': 'true' },
      h('circle', { cx: 7, cy: 7, r: 4.5 }), h('path', { d: 'M10.5 10.5L14 14', strokeLinecap: 'round' }))
    const ICON_REFRESH = h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'aria-hidden': 'true' },
      h('path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3', strokeLinecap: 'round', strokeLinejoin: 'round' }))
    const ICON_BACK = h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'aria-hidden': 'true' },
      h('path', { d: 'M10 3L5 8l5 5', strokeLinecap: 'round', strokeLinejoin: 'round' }))
    // 「N积分」按钮前的解锁图标(开锁:锁梁打开 + 圆角锁体),与 SEARCH/BACK 同一套 16 视窗 1.5 描边
    const ICON_UNLOCK = h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'aria-hidden': 'true' },
      h('rect', { x: 3, y: 7, width: 10, height: 7, rx: 1.5 }),
      h('path', { d: 'M5.5 7V4.5a2.5 2.5 0 0 1 5 0', strokeLinecap: 'round' }))
    const ICON_CALENDAR = h('svg', { className: 'dsh-skillhub-signin-icon', width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
      h('rect', { x: 3, y: 4, width: 18, height: 18, rx: 2, ry: 2 }),
      h('line', { x1: 16, y1: 2, x2: 16, y2: 6 }),
      h('line', { x1: 8, y1: 2, x2: 8, y2: 6 }),
      h('line', { x1: 3, y1: 10, x2: 21, y2: 10 }))
    const ICON_GITHUB = h('svg', { className: 'dsh-skillhub-star-btn-icon', width: 14, height: 14, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true' },
      h('path', { d: 'M12 .5a11.5 11.5 0 0 0-3.64 22.41c.58.11.79-.25.79-.56v-2.17c-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.68-1.28-1.68-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.03 1.76 2.69 1.25 3.35.96.1-.74.4-1.25.73-1.54-2.55-.29-5.23-1.28-5.23-5.7 0-1.26.45-2.29 1.18-3.1-.12-.29-.51-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11 11 0 0 1 5.79 0c2.21-1.49 3.18-1.18 3.18-1.18.62 1.59.23 2.76.11 3.05.73.81 1.18 1.84 1.18 3.1 0 4.43-2.69 5.41-5.25 5.69.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .5z' }))
    const ICON_GITHUB_STAR = h('svg', { className: 'dsh-skillhub-star-btn-icon', width: 13, height: 13, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true' },
      h('path', { d: 'M12 2.5l2.95 5.98 6.6.96-4.77 4.65 1.13 6.57L12 17.55l-5.91 3.11 1.13-6.57L2.45 9.44l6.6-.96L12 2.5z' }))
    const ICON_CROWN = h('svg', { className: 'dsh-skillhub-wallet-icon', width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
      h('path', { d: 'M3 8l4.5 3.5L12 5l4.5 6.5L21 8l-1.6 10H4.6L3 8z', fill: 'currentColor' }),
      h('rect', { x: 4.6, y: 18.6, width: 14.8, height: 2.2, rx: 1.1, fill: 'currentColor' }))
    // 会员弹窗(照官网):普通会员的灰色皇冠、权益行的绿色对勾与灰色叉号
    const ICON_MEMBER_CROWN = h('svg', { className: 'dsh-skillhub-member-crown', width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
      h('path', { d: 'M3 8l4.5 3.5L12 5l4.5 6.5L21 8l-1.6 10H4.6L3 8z', fill: 'currentColor' }),
      h('rect', { x: 4.6, y: 18.6, width: 14.8, height: 2.2, rx: 1.1, fill: 'currentColor' }),
      h('circle', { cx: 12, cy: 13.5, r: 1.6, fill: 'var(--dsw-alias-bg-overlay)', opacity: '0.85' }))
    const ICON_BENEFIT_CHECK = h('svg', { className: 'dsh-skillhub-member-check', width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
      h('polyline', { points: '20 6 9 17 4 12' }))
    const ICON_BENEFIT_CROSS = h('svg', { className: 'dsh-skillhub-member-cross', width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
      h('line', { x1: 18, y1: 6, x2: 6, y2: 18 }),
      h('line', { x1: 6, y1: 6, x2: 18, y2: 18 }))
    const ICON_INFO = h('svg', { className: 'dsh-skillhub-recharge-info-icon', width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
      h('circle', { cx: 12, cy: 12, r: 10 }),
      h('line', { x1: 12, y1: 16, x2: 12, y2: 12 }),
      h('line', { x1: 12, y1: 8, x2: 12.01, y2: 8 }))
    const ICON_SHIELD = h('svg', { className: 'dsh-skillhub-recharge-assurance-icon', width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
      h('path', { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' }),
      h('path', { d: 'M9 12l2 2 4-4' }))
    const ICON_CLOCK = h('svg', { className: 'dsh-skillhub-recharge-assurance-icon', width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
      h('circle', { cx: 12, cy: 12, r: 10 }),
      h('polyline', { points: '12 6 12 12 16 14' }))
    const ICON_STAR = h('svg', { className: 'dsh-skillhub-recharge-assurance-icon', width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
      h('polygon', { points: '12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2' }))
    const ICON_POINTS = h('svg', { className: 'dsh-skillhub-wallet-icon', width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
      h('circle', { cx: 12, cy: 12, r: 10, fill: '#f59e0b' }),
      h('path', { d: 'M15.2 8.6c-.5-.9-1.6-1.4-3.2-1.4-1.9 0-3.1.8-3.1 2.1 0 1.2 1 1.7 2.8 2.1l1.2.3c1.2.3 1.6.6 1.6 1.2 0 .8-.8 1.3-2.1 1.3-1.4 0-2.3-.5-2.8-1.5l-1.6.9c.7 1.3 2 2 4.4 2 2.3 0 3.7-1 3.7-2.6 0-1.2-.8-1.8-2.8-2.2l-1.3-.3c-1.1-.3-1.5-.5-1.5-1.1 0-.7.7-1.1 1.8-1.1 1.1 0 1.9.4 2.3 1.2l1.6-.9zM12.9 6h-1.8v2h1.8V6zm0 10h-1.8v2h1.8v-2z', fill: '#fff' }))
    const ICON_CHEVRON = h('svg', { className: 'dsh-skillhub-account-chevron', width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'aria-hidden': 'true' },
      h('path', { d: 'M4 6l4 4 4-4', strokeLinecap: 'round', strokeLinejoin: 'round' }))
    // 排序下拉框自绘的下拉箭头:select 关掉原生外观后由容器绝对定位在右侧,与文字留出间距
    const SELECT_CHEVRON = h('svg', { className: 'dsh-skillhub-select-chevron', width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'aria-hidden': 'true' },
      h('path', { d: 'M4 6l4 4 4-4', strokeLinecap: 'round', strokeLinejoin: 'round' }))
    const SPINNER = h('span', { className: 'dsh-skillhub-spinner', 'aria-hidden': 'true' })

    // ── 展示组件 ───────────────────────────────────────────────────────────
    function Tag({ tone = '', children }) {
      return h('span', { className: `dsh-skillhub-tag${tone ? ` dsh-skillhub-tag-${tone}` : ''}` }, children)
    }

    function State({ title, hint, children }) {
      return h('div', { className: 'dsh-skillhub-state' },
        children,
        title ? h('p', { className: 'dsh-skillhub-state-title' }, title) : null,
        hint ? h('p', { className: 'dsh-skillhub-muted' }, hint) : null)
    }

    // ── Markdown 渲染:与「插件-发现页」相同的轻量解析(不引入第三方包) ──
    // 支持围栏代码块 + mermaid 图、标题/引用/表格/列表/段落、徽章/块图片、
    // 行内粗体/斜体/删除线/代码/链接/自动链接,以及白名单内嵌 HTML(DOMParser 安全重建节点)。

    let mermaidMod = null
    let mermaidLoading = null
    function loadMermaid() {
      if (mermaidMod) return Promise.resolve(mermaidMod)
      if (!mermaidLoading) {
        mermaidLoading = import('https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs')
          .then((m) => {
            const mm = m.default
            mm.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'default' })
            mermaidMod = mm
            return mm
          })
          .catch((err) => { mermaidLoading = null; throw err })
      }
      return mermaidLoading
    }

    // unicode 安全的 base64url(mermaid.ink 图源参数)
    function b64url(text) {
      return btoa(unescape(encodeURIComponent(text))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    }

    let mermaidSeq = 0
    function MermaidBlock({ code }) {
      const [state, setState] = useState({ mode: 'loading', html: '', imgUrl: '' })
      const [imgFail, setImgFail] = useState(false)
      useEffect(() => {
        let alive = true
        setState({ mode: 'loading', html: '', imgUrl: '' })
        setImgFail(false)
        const id = 'dsh-skillhub-mmd-' + (++mermaidSeq)
        loadMermaid().then((mm) => mm.render(id, code)).then((res) => {
          if (alive) setState({ mode: 'ok', html: res && res.svg ? res.svg : '', imgUrl: '' })
        }).catch(() => {
          if (!alive) return
          setState({ mode: 'img', html: '', imgUrl: 'https://mermaid.ink/img/' + b64url(code) })
        })
        return () => { alive = false }
      }, [code])
      if (state.mode === 'ok' && state.html) {
        return h('div', { className: 'dsh-skillhub-markdown-mermaid', dangerouslySetInnerHTML: { __html: state.html } })
      }
      if (state.mode === 'img' && state.imgUrl && !imgFail) {
        return h('img', {
          className: 'dsh-skillhub-markdown-image dsh-skillhub-markdown-mermaid-img',
          src: state.imgUrl, alt: 'mermaid', loading: 'lazy', referrerPolicy: 'no-referrer',
          onError: () => setImgFail(true),
        })
      }
      if (state.mode === 'loading') return h('p', { className: 'dsh-skillhub-markdown-note' }, '⏳ mermaid…')
      // 本地渲染失败且在线图不可用:退回源码块,信息不丢
      return h('pre', { className: 'dsh-skillhub-markdown-pre' }, h('code', null, code))
    }

    // 无语言标注的围栏块首行像 mermaid 语法也按图渲染(容错常见 README 写法)
    const MERMAID_SNIFF_RE = /^\s*(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(-v2)?|erDiagram|gantt|pie|mindmap|timeline|journey|gitGraph|requirementDiagram|C4Context)\b/

    function resolveMarkdownAssetUrls(url, baseUrl) {
      const raw = String(url || '').trim()
      if (!raw) return []
      if (/^(https?:\/\/|data:image\/)/i.test(raw)) return [raw]
      if (raw.startsWith('//')) return [`https:${raw}`]
      const bases = Array.isArray(baseUrl) ? baseUrl : [baseUrl]
      const out = []
      for (const base of bases) {
        if (!/^https?:\/\//i.test(String(base || ''))) continue
        const github = /^https:\/\/github\.com\/([^/]+)\/([^/?#]+)(?:[/?#]|$)/i.exec(String(base))
        let resolved = ''
        if (github) {
          const cleaned = raw.replace(/^\.\//, '').replace(/^\/+/, '')
          resolved = `https://raw.githubusercontent.com/${github[1]}/${github[2]}/HEAD/${cleaned}`
        } else {
          try {
            resolved = new URL(raw, String(base).endsWith('/') ? String(base) : `${base}/`).toString()
          } catch {
            resolved = ''
          }
        }
        if (resolved && /^(https?:\/\/|data:image\/)/i.test(resolved) && !out.includes(resolved)) out.push(resolved)
      }
      return out
    }

    function resolveMarkdownAssetUrl(url, baseUrl) {
      return resolveMarkdownAssetUrls(url, baseUrl)[0] || ''
    }

    function resolveMarkdownLinkUrl(url, baseUrl) {
      const raw = String(url || '').trim()
      if (!raw) return ''
      if (/^(https?:\/\/|mailto:|#)/i.test(raw)) return raw
      if (raw.startsWith('//')) return `https:${raw}`
      const bases = Array.isArray(baseUrl) ? baseUrl : [baseUrl]
      const primary = bases.find((base) => /^https:\/\/github\.com\//i.test(String(base || ''))) || bases.find((base) => /^https?:\/\//i.test(String(base || ''))) || ''
      if (!/^https?:\/\//i.test(String(primary || ''))) return ''
      const github = /^https:\/\/github\.com\/([^/]+)\/([^/?#]+)(?:[/?#]|$)/i.exec(primary)
      if (github) {
        const cleaned = raw.replace(/^\.\//, '').replace(/^\/+/, '')
        return `https://github.com/${github[1]}/${github[2]}/blob/HEAD/${cleaned}`
      }
      try {
        return new URL(raw, primary.endsWith('/') ? primary : `${primary}/`).toString()
      } catch {
        return ''
      }
    }

    /**
     * README 来自 npm 包,其中的相对图片也跟着包一起发布:
     * 优先走 npm CDN(jsDelivr / unpkg,国内可达),再退回 GitHub 仓库(含 monorepo 包目录猜测)。
     */

    const BADGE_URL_RE = /\.svg(?:[?#]|$)|shields\.io|badge|travis|circleci|codecov/i

    // ── README 内嵌 HTML 支持 ──
    // 用浏览器原生 DOMParser 解析(解析阶段不执行脚本、不加载资源),白名单标签/属性后
    // 重建 React 节点:脚本类标签整体丢弃,未知标签剥壳只留文字;不透传 class/style,
    // 杜绝样式冲突;javascript: 等危险协议的链接/图片直接丢弃。不用 dangerouslySetInnerHTML。
    // 注:<source> 故意不在白名单——宿主 React 对它抛 #137(element type invalid),
    // 剥壳后其 <img> 子节点照常渲染(深色模式图标退化为浅色图,信息不丢)。
    const HTML_ALLOWED = {
      a: ['href', 'title'], img: ['src', 'srcset', 'alt', 'title', 'width', 'height', 'align'],
      picture: [],
      p: ['align'], div: ['align'], span: [], center: [], font: ['color', 'size'],
      strong: [], b: [], em: [], i: [], u: [], s: [], del: [], ins: [], mark: [], small: [], big: [],
      sub: [], sup: [], abbr: ['title'], time: ['datetime'], kbd: [], code: [], br: [], hr: [],
      h1: ['align'], h2: ['align'], h3: ['align'], h4: ['align'], h5: ['align'], h6: ['align'],
      ul: [], ol: ['start', 'type'], li: [],
      table: [], thead: [], tbody: [], tr: [], th: ['colspan', 'rowspan', 'align'], td: ['colspan', 'rowspan', 'align'],
      blockquote: [], pre: [], figure: [], figcaption: [], details: ['open'], summary: [],
    }
    const HTML_DROP_RE = /^(script|style|iframe|object|embed|form|input|button|textarea|select|link|meta|base|template|svg|math|video|audio|canvas)$/i
    // 段落文本出现白名单 HTML 标签 → 走 DOM 解析;<https://…> 自动链接因非标签名不会误判
    const HTML_TAG_RE = /<(p|div|span|a|img|picture|source|br|hr|strong|b|em|i|u|s|del|ins|mark|small|big|sub|sup|abbr|time|kbd|code|ul|ol|li|table|thead|tbody|tr|th|td|h[1-6]|blockquote|pre|figure|figcaption|details|summary|center|font)(\s|\/?>)/i
    // 行首块级 HTML 标签 → 整块收集后一次解析(避免 table/details 等内部含空行被段落切分截断)
    const HTML_BLOCK_TAG_RE = /^(p|div|center|table|details|summary|ul|ol|blockquote|pre|figure|picture|h[1-6])$/
    // README 常见写法:HTML 块(details/table)里夹着 Markdown 文本。纯文本节点仍原样输出,带 Markdown 语法的再解析。
    const MARKDOWN_IN_HTML_RE = /!\[[^\]]*\]\([^)]+\)|\[[^\]]+\]\([^)]+\)|(?:^|\n)\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|```)|\*\*[^*\n]+\*\*|~~[^~\n]+~~/
    const INLINE_HTML_PARENTS = new Set(['summary', 'p', 'span', 'a', 'code', 'td', 'th', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'mark', 'small', 'big', 'sub', 'sup', 'abbr', 'time', 'kbd', 'font'])
    const HTML_CLASS = {
      p: 'dsh-skillhub-markdown-p',
      ul: 'dsh-skillhub-markdown-list', ol: 'dsh-skillhub-markdown-list',
      h1: 'dsh-skillhub-markdown-h1', h2: 'dsh-skillhub-markdown-h2', h3: 'dsh-skillhub-markdown-h3',
      h4: 'dsh-skillhub-markdown-h4', h5: 'dsh-skillhub-markdown-h5', h6: 'dsh-skillhub-markdown-h6',
      blockquote: 'dsh-skillhub-markdown-quote',
      pre: 'dsh-skillhub-markdown-pre',
      hr: 'dsh-skillhub-markdown-hr',
      table: 'dsh-skillhub-markdown-table',
    }

    function makeMarkdownAnchor(href, kids, title, key) {
      const attrs = { href, target: '_blank', rel: 'noopener noreferrer' }
      if (title) attrs.title = title
      if (typeof key === 'string') attrs.key = key
      return h('a', attrs, kids)
    }

    // DOM 树 → React 节点(白名单递归);keyPrefix 保证跨段落 key 唯一
    function htmlNodes(rootEl, baseUrl, keyPrefix) {
      const seq = { n: 0 }
      const walk = (parent, isRoot) => {
        const out = []
        for (const node of Array.from(parent.childNodes || [])) {
          if (node.nodeType === 3) { // 文本节点
            const txt = String(node.nodeValue || '')
            if (txt && !(isRoot && !txt.trim())) {
              if (MARKDOWN_IN_HTML_RE.test(txt)) {
                const parentTag = String(parent.tagName || '').toLowerCase()
                if (INLINE_HTML_PARENTS.has(parentTag)) {
                  out.push(...renderInlineMarkdown(txt, { baseUrl }, `${keyPrefix}t${seq.n++}-`))
                } else {
                  out.push(...renderMarkdownBlocks(txt, { baseUrl }, `${keyPrefix}t${seq.n++}-`))
                }
              } else {
                out.push(txt)
              }
            }
            continue
          }
          if (node.nodeType !== 1) continue // 注释等跳过
          const tag = String(node.tagName || '').toLowerCase()
          if (HTML_DROP_RE.test(tag)) continue
          const allowed = HTML_ALLOWED[tag]
          if (!allowed) { out.push(...walk(node, false)); continue } // 未知标签:剥壳留文字
          const attrs = {}
          for (const name of allowed) {
            const v = node.getAttribute(name)
            if (v != null && v !== '') attrs[name] = v
          }
          const kids = walk(node, false)
          if (tag === 'a') {
            const href = attrs.href != null ? resolveMarkdownLinkUrl(attrs.href, baseUrl) : ''
            if (href && /^(https?:\/\/|mailto:|#)/i.test(href)) {
              out.push(makeMarkdownAnchor(href, kids, attrs.title, keyPrefix + (seq.n++)))
            } else {
              out.push(...kids) // 无 href 或危险协议:退化为纯内容
            }
            continue
          }
          if (tag === 'img') {
            const src = attrs.src != null ? resolveMarkdownAssetUrl(attrs.src, baseUrl) : ''
            if (!src || !/^(https?:\/\/|data:image\/)/i.test(src)) continue
            const hNum = parseInt(attrs.height, 10)
            out.push(h(MarkdownImage, {
              key: keyPrefix + (seq.n++),
              src,
              alt: attrs.alt || '',
              title: attrs.title,
              width: attrs.width,
              height: attrs.height,
              baseUrl,
              badge: BADGE_URL_RE.test(src) || (hNum > 0 && hNum <= 40),
            }))
            continue
          }
          const props = Object.assign({}, attrs, { key: keyPrefix + (seq.n++) })
          if (HTML_CLASS[tag]) props.className = HTML_CLASS[tag]
          out.push(h(tag, props, kids))
        }
        return out
      }
      return walk(rootEl, true)
    }

    // HTML 文本 → React 节点数组;DOMParser 不可用或解析为空时返回 null(调用方走 markdown 通道)
    function renderHtmlBlock(text, baseUrl, keyPrefix) {
      if (typeof DOMParser !== 'function') return null
      try {
        const doc = new DOMParser().parseFromString(String(text), 'text/html')
        const nodes = htmlNodes(doc.body, baseUrl, keyPrefix)
        return nodes.length ? nodes : null
      } catch { return null }
    }

    // 占位符还原:把 s 里 \u0000<idx>\u0000 换回暂存的节点
    function restoreInline(s, tokens) {
      const parts = String(s).split(/\u0000(\d+)\u0000/g)
      const out = []
      for (let i = 0; i < parts.length; i++) {
        if (i % 2 === 1) out.push(tokens[Number(parts[i])])
        else if (parts[i]) out.push(parts[i])
      }
      return out
    }

    // 行内解析(占位符两段式):粗体/删除线 → 图片 → 链接 → 行内代码 → 斜体 → 自动链接。
    // 图片先于链接,使 [![徽章](i)](l) 外链图可用;粗体内部递归解析,粗体套链接/链接套图片均正常。
    function renderInlineMarkdown(text, options = {}, keyPrefix = '') {
      const baseUrl = options.baseUrl || ''
      const tokens = []
      let seq = 0
      const nextKey = (kind) => `${keyPrefix}${kind}${seq++}`
      const stash = (node) => { tokens.push(node); return '\u0000' + (tokens.length - 1) + '\u0000' }
      const stashText = (value) => { tokens.push(value); return '\u0000' + (tokens.length - 1) + '\u0000' }
      const makeLink = (rawHref, kids, title) => {
        const href = resolveMarkdownLinkUrl(rawHref, baseUrl)
        if (!href || !/^(https?:\/\/|mailto:|#)/i.test(href)) {
          return h('span', { key: nextKey('span') }, kids)
        }
        return makeMarkdownAnchor(href, kids, title, nextKey('a'))
      }
      let s = String(text ?? '')
      s = s.replace(/\*\*([^*]+)\*\*/g, (m0, inner) => stash(h('strong', { key: nextKey('s') },
        renderInlineMarkdown(inner, options, `${keyPrefix}s${seq}-`))))
      s = s.replace(/~~([^~]+)~~/g, (m0, inner) => stash(h('del', { key: nextKey('d') }, restoreInline(inner, tokens))))
      s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+["']([^"']*)["'])?\)/g, (m0, alt, url, title) => {
        const resolved = resolveMarkdownAssetUrl(url, baseUrl)
        return stash(h(MarkdownImage, {
          key: nextKey('i'),
          src: url,
          alt: alt || '',
          title,
          baseUrl,
          badge: BADGE_URL_RE.test(resolved),
        }))
      })
      s = s.replace(/\[([^\]]*)\]\(([^)\s]+)(?:\s+["']([^"']*)["'])?\)/g, (m0, label, url, title) =>
        stash(makeLink(url, restoreInline(label, tokens), title)))
      s = s.replace(/`([^`]+)`/g, (m0, c) => stash(h('code', { key: nextKey('c') }, c)))
      s = s.replace(/\*([^*\n]+)\*/g, (m0, inner) => stash(h('em', { key: nextKey('e') }, restoreInline(inner, tokens))))
      s = s.replace(/<((?:https?:\/\/|mailto:)[^>\s]+)>/g, (m0, url) => stash(makeLink(url, [url])))
      // 裸自动链接:<https://…> 与 http(s)://…(URL 中间允许点/斜杠,仅结尾剔除标点)
      const TRAIL_PUNCT = /([.,;:!?"'）)\u3001\u3002\uff0c\uff1b\uff1a\uff01\uff1f\u201d\u2019]|[^\x20-\x7e])+$/
      s = s.replace(/(^|[\s(])(https?:\/\/[^\s<>()\u0000]+)/g, (m0, pre, rawUrl) => {
        const trailMatch = TRAIL_PUNCT.exec(rawUrl)
        const trail = trailMatch ? trailMatch[0] : ''
        const url = trail ? rawUrl.slice(0, -trail.length) : rawUrl
        return stashText(pre) + (url ? stash(makeLink(url, [url])) : '') + (trail ? stashText(trail) : '')
      })
      return restoreInline(s, tokens)
    }

    function MarkdownImage({ src, alt, baseUrl, badge = false, title, width, height }) {
      const [attempt, setAttempt] = useState(0)
      const candidates = resolveMarkdownAssetUrls(src, baseUrl)
      const resolved = candidates[attempt] || ''
      const safe = /^(https?:\/\/|data:image\/)/i.test(resolved)
      if (!safe) {
        return alt
          ? h('span', { className: badge ? 'dsh-skillhub-markdown-image-alt dsh-skillhub-markdown-image-alt-inline' : 'dsh-skillhub-markdown-image-alt' }, alt)
          : null
      }
      const props = {
        className: badge ? 'dsh-skillhub-markdown-image dsh-skillhub-markdown-image-inline' : 'dsh-skillhub-markdown-image',
        src: resolved,
        alt: alt || '',
        loading: 'lazy',
        referrerPolicy: 'no-referrer',
        onError: () => setAttempt(attempt + 1),
      }
      if (title) props.title = title
      if (width) props.width = width
      if (height) props.height = height
      return h('img', props)
    }

    function splitMarkdownTableRow(line) {
      const trimmed = String(line || '').trim().replace(/^\|/, '').replace(/\|$/, '')
      return trimmed.split('|').map((cell) => cell.trim())
    }

    function isMarkdownTableSeparator(line) {
      return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(String(line || ''))
    }

    /** 块级 Markdown:围栏代码块 / mermaid / 标题 / 引用 / 表格 / 列表 / 段落 / 内嵌 HTML。 */
    function renderMarkdownBlocks(markdown, options = {}, keyPrefix = '') {
      const baseUrl = options.baseUrl || ''
      const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n')
      const blocks = []
      const para = []
      let index = 0
      let key = 0
      const nextKey = (prefix) => `${keyPrefix}${prefix}${key++}`
      const flushPara = () => {
        if (!para.length) return
        const text = para.join(' ')
        para.length = 0
        const htmlKids = HTML_TAG_RE.test(text) ? renderHtmlBlock(text, baseUrl, `${keyPrefix}h${key++}-`) : null
        if (htmlKids) { blocks.push(...htmlKids); return }
        blocks.push(h('p', { key: nextKey('p'), className: 'dsh-skillhub-markdown-p' },
          renderInlineMarkdown(text, { baseUrl }, `${keyPrefix}p${key}-`)))
      }
      while (index < lines.length) {
        const line = lines[index]
        // 行首块级 HTML 标签(且处于段落边界):按同名标签配对整块收集,一次 DOM 解析。
        // 空标签(img/br/hr 等自闭合)不在此列,交给段落通道;配不上闭合就收到 EOF。
        if (!para.length && typeof DOMParser === 'function' && /^\s*</.test(line)) {
          const bm = line.match(/^\s*<([a-zA-Z][a-zA-Z0-9]*)(?=[\s/>])/)
          const btag = bm && bm[1].toLowerCase()
          if (btag && HTML_BLOCK_TAG_RE.test(btag)) {
            const buf = []
            let depth = 0
            while (index < lines.length) {
              const l2 = lines[index]
              const openM = l2.match(new RegExp('<' + btag + '(?=[\\s/>])', 'gi'))
              const closeM = l2.match(new RegExp('</' + btag + '>', 'gi'))
              depth += ((openM && openM.length) || 0) - ((closeM && closeM.length) || 0)
              buf.push(l2)
              index += 1
              if (depth <= 0) break
            }
            flushPara()
            const htmlKids = renderHtmlBlock(buf.join('\n'), baseUrl, `${keyPrefix}hb${key++}-`)
            if (htmlKids) { blocks.push(...htmlKids); continue }
            // DOM 解析失败:退回 markdown 通道逐行消化
            for (const row of buf) para.push(row.trim())
            continue
          }
        }
        if (/^```/.test(line.trim())) {
          flushPara()
          const lang = line.trim().replace(/^`{3,}/, '').trim().toLowerCase()
          const buf = []
          index += 1
          while (index < lines.length && !/^```/.test(lines[index].trim())) {
            buf.push(lines[index])
            index += 1
          }
          if (index < lines.length) index += 1
          const codeText = buf.join('\n')
          if (lang === 'mermaid' || (!lang && MERMAID_SNIFF_RE.test(codeText))) {
            blocks.push(h(MermaidBlock, { code: codeText, key: nextKey('m') }))
          } else {
            blocks.push(h('pre', { key: nextKey('c'), className: 'dsh-skillhub-markdown-pre' }, h('code', null, codeText)))
          }
          continue
        }
        // 引用块(> 行,支持连续多行合并)
        if (/^\s*>\s?/.test(line)) {
          flushPara()
          const buf = []
          while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
            buf.push(lines[index].replace(/^\s*>\s?/, ''))
            index += 1
          }
          blocks.push(h('blockquote', { key: nextKey('q'), className: 'dsh-skillhub-markdown-quote' },
            renderMarkdownBlocks(buf.join('\n'), options, `${keyPrefix}q${key}-`)))
          continue
        }
        // 表格(行内含 |,第二行是分隔行;兼容不带前导 | 的写法)
        if (line.includes('|') && index + 1 < lines.length && isMarkdownTableSeparator(lines[index + 1])) {
          flushPara()
          const headerCells = splitMarkdownTableRow(line)
          const rows = []
          index += 2
          while (index < lines.length && lines[index].includes('|') && lines[index].trim()) {
            if (!isMarkdownTableSeparator(lines[index])) rows.push(splitMarkdownTableRow(lines[index]))
            index += 1
          }
          blocks.push(h('div', { key: nextKey('t'), className: 'dsh-skillhub-markdown-table-wrap' },
            h('table', { className: 'dsh-skillhub-markdown-table' },
              h('thead', null, h('tr', null, headerCells.map((cell, cellIndex) =>
                h('th', { key: cellIndex }, renderInlineMarkdown(cell, { baseUrl }, `${keyPrefix}th${cellIndex}-`))))),
              rows.length
                ? h('tbody', null, rows.map((row, rowIndex) =>
                  h('tr', { key: rowIndex }, headerCells.map((_, cellIndex) =>
                    h('td', { key: cellIndex }, renderInlineMarkdown(row[cellIndex] || '', { baseUrl }, `${keyPrefix}td${rowIndex}-${cellIndex}-`))))))
                : null)))
          continue
        }
        const heading = /^(#{1,6})\s+(.*)$/.exec(line)
        if (heading) {
          flushPara()
          const level = Math.min(6, heading[1].length)
          blocks.push(h(`h${level}`, { key: nextKey('h'), className: `dsh-skillhub-markdown-h${level}` },
            renderInlineMarkdown(heading[2].trim(), { baseUrl }, `${keyPrefix}h${level}-`)))
          index += 1
          continue
        }
        if (/^(\s*([-*_])\s*){3,}$/.test(line)) {
          flushPara()
          blocks.push(h('hr', { key: nextKey('hr'), className: 'dsh-skillhub-markdown-hr' }))
          index += 1
          continue
        }
        const listMatch = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line)
        if (listMatch) {
          flushPara()
          const ordered = Boolean(listMatch[2])
          const matcher = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/
          const items = []
          while (index < lines.length) {
            const m2 = matcher.exec(lines[index])
            if (!m2) break
            items.push(m2[1])
            index += 1
          }
          blocks.push(h(ordered ? 'ol' : 'ul', { key: nextKey('l'), className: 'dsh-skillhub-markdown-list' },
            items.map((item, itemIndex) =>
              h('li', { key: itemIndex }, renderInlineMarkdown(item, { baseUrl }, `${keyPrefix}li${itemIndex}-`)))))
          continue
        }
        if (!line.trim()) { flushPara(); index += 1; continue }
        para.push(line.trim())
        index += 1
      }
      flushPara()
      return blocks
    }

    function Markdown({ source, baseUrl }) {
      return h('div', { className: 'dsh-skillhub-markdown' }, renderMarkdownBlocks(source, { baseUrl }))
    }

    /** 作者:头像 + 名字(站点没给头像时退回首字圆点)。 */
    function Author({ name, avatarUrl }) {
      const [failed, setFailed] = useState(false)
      if (!name) return null
      const src = typeof avatarUrl === 'string' && /^https?:\/\//i.test(avatarUrl) ? avatarUrl : ''
      return h('span', { className: 'dsh-skillhub-author' },
        src && !failed
          ? h('img', { className: 'dsh-skillhub-avatar', src, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onError: () => setFailed(true) })
          : h('span', { className: 'dsh-skillhub-avatar dsh-skillhub-avatar-fallback', 'aria-hidden': 'true' }, Array.from(name)[0] || '?'),
        h('span', { className: 'dsh-skillhub-author-name' }, name))
    }

    /** 调用标签:技能在对话里的调用名 /<normalizedName>。 */
    function InvokeLabel({ skill }) {
      const cmd = `/${skill.normalizedName}`
      return h('code', { className: 'dsh-skillhub-invoke', title: T('invokeHint', { cmd }) }, cmd)
    }

    /** 卡片 / 详情 /最近收录共用:已安装 → 🔓N积分 → 安装。 */
    function SkillAction({ skill, view, onInstall, small = true }) {
      const paid = !skill.isFree && Number(skill.price) > 0
      const className = `dsh-skillhub-button dsh-skillhub-button-primary${small ? ' dsh-skillhub-button-sm' : ''}`
      if (view.installed) return h(Tag, { tone: 'done' }, T('installedTag'))
      if (paid && view.purchased === false) {
        return h('button', { type: 'button', className, disabled: view.busy, 'aria-label': T('unlockInstallAria', { price: PRICE(skill.price) }), onClick: () => onInstall(skill) },
          ICON_UNLOCK, T('unlockInstall', { price: PRICE(skill.price) }))
      }
      return h('button', { type: 'button', className, disabled: view.busy, onClick: () => onInstall(skill) }, T(view.busy ? 'installing' : 'install'))
    }

    /** 版本 · ↓下载数 · ★点赞数(v0.1.219 · ↓ 4.2M · ★ 9.4k 这种紧凑写法;哪项没有就省略,悬停看完整数字)。 */
    function Stats({ skill, version = true }) {
      const downloads = Math.trunc(Number(skill.downloadCount) || 0)
      const likes = Math.trunc(Number(skill.likeCount) || 0)
      const versionNo = version ? strOf(skill.versionNo) : ''
      const items = [
        versionNo ? h('span', { key: 'v', title: T('versionStat', { version: versionNo }) }, `v${versionNo}`) : null,
        h('span', { key: 'd', title: T('downloads', { n: count(downloads) }) }, `↓ ${compactStat(downloads)}`),
        h('span', { key: 'l', title: T('likes', { n: count(likes) }) }, `★ ${compactStat(likes)}`),
      ].filter(Boolean)
      return h('span', { className: 'dsh-skillhub-stats' },
        items.map((item, index) => [index > 0 ? h('span', { key: `sep${index}`, className: 'dsh-skillhub-meta-sep' }, '·') : null, item]))
    }

    /** 一行元信息:分类标签 · 作者头像与名字 · 版本/下载/点赞 · 日期(哪项没有就省略);tags 是排在最前面的标签(价格 / 精选等)。 */
    function MetaRow({ skill, date = true, version = true, category = true, tags = null }) {
      return h('div', { className: 'dsh-skillhub-meta-row' },
        category && skill.category ? h(Tag, null, skill.category) : null,
        tags,
        h(Author, { name: authorOf(skill), avatarUrl: skill.ownerAvatarUrl }),
        h(Stats, { skill, version }),
        date && DATE(skill.updatedAt) ? h('span', null, T('updatedAt', { date: DATE(skill.updatedAt) })) : null)
    }

    /** 卡片标题里的技能名:单行,放不下时省略。 */
    function SkillName({ skill, onOpen }) {
      return h('button', { type: 'button', className: 'dsh-skillhub-card-name', onClick: () => onOpen(skill), title: skill.description || '' }, skill.name)
    }

    /**
     * 主列表里的一张技能卡(两列)。标题行 = 技能名(… 已购标签) … 操作按钮(与名字垂直居中);
     * 不显示精选标签和 /xxx 调用名标签(用户要求;调用指令只在详情页和已安装列表里给)。
     * 作者 · 下载 · 点赞用小字紧随标题行其下作次要信息,再往下是两行简介;与「最近收录」小卡同结构。
     */
    function SkillCard({ skill, view, onOpen, onInstall }) {
      return h('li', { className: 'dsh-skillhub-card', 'data-skill-name': skill.normalizedName },
        h('div', { className: 'dsh-skillhub-card-main' },
          h('div', { className: 'dsh-skillhub-card-title' },
            h('div', { className: 'dsh-skillhub-card-lead' },
              h(SkillName, { skill, onOpen }),
              view.purchased ? h(Tag, null, T('purchased')) : null), // 已购标签保留(用户只要求去掉精选与调用名);精选标签不再显示
            h('div', { className: 'dsh-skillhub-card-end' }, h(SkillAction, { skill, view, onInstall }))),
          h(MetaRow, { skill }),
          skill.description ? h('div', { className: 'dsh-skillhub-desc', title: skill.description }, skill.description) : null))
    }

    /**
     * 「最近收录」横向栏里的一张卡(三张一屏)。窄卡里每行都不换行:标题行只有名字(超长省略)+ 按钮,
     * 小字行是作者 · 下载 · 赞,简介固定占两行 —— 三张卡结构一致、等高,短的也不会在底部留白。不显示精选标签。
     * 小卡不放调用指令,列表卡和详情页才有。
     */
    function RailCard({ skill, view, onOpen, onInstall }) {
      return h('li', { className: 'dsh-skillhub-rail-card', 'data-skill-name': skill.normalizedName },
        h('div', { className: 'dsh-skillhub-card-title' },
          h('div', { className: 'dsh-skillhub-card-lead' },
            h('button', { type: 'button', className: 'dsh-skillhub-card-name', onClick: () => onOpen(skill), title: skill.description || '' }, skill.name)),
          h('div', { className: 'dsh-skillhub-card-end' }, h(SkillAction, { skill, view, onInstall }))),
        h(MetaRow, { skill, date: false, category: false }),
        skill.description ? h('div', { className: 'dsh-skillhub-desc', title: skill.description }, skill.description) : null)
    }

    /** 插件图标:站点头像/图标加载失败或未配置时退回通用插件图标(不显示空位)。 */

    function railMetrics(el) {
      const items = el.querySelectorAll ? el.querySelectorAll('[data-skill-name]') : []
      const first = items[0]
      if (!first) return null
      let gap = 0
      try { gap = Number.parseFloat(getComputedStyle(el).columnGap) || 0 } catch { gap = 0 }
      return { scrollLeft: el.scrollLeft, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, cardWidth: first.getBoundingClientRect().width, gap, count: items.length }
    }
    function railPageOffset(metrics, direction) {
      if (!metrics || !metrics.clientWidth || !metrics.cardWidth || metrics.count <= 0) return null
      const stride = metrics.cardWidth + metrics.gap
      const perPage = Math.max(1, Math.round((metrics.clientWidth + metrics.gap) / stride))
      const pages = Math.ceil(metrics.count / perPage)
      if (pages <= 1) return null
      const stepWidth = stride * perPage
      const maxLeft = Math.max(0, metrics.scrollWidth - metrics.clientWidth)
      const current = metrics.scrollLeft >= maxLeft - 1 ? pages - 1 : Math.min(pages - 1, Math.round(metrics.scrollLeft / stepWidth))
      const target = direction === null ? (current + 1) % pages : Math.min(pages - 1, Math.max(0, current + direction))
      if (target === current) return null
      return target === pages - 1 ? maxLeft : Math.min(maxLeft, target * stepWidth)
    }

    /** 「最近收录」:固定 3 屏,每 5 秒自动翻到下一屏、末屏绕回第一屏;鼠标悬停/键盘聚焦在里面时暂停,头部左右按钮手动翻屏。 */
    function LatestRail({ latest, view, onOpen, onInstall, onRetry, titleKey = 'latestTitle' }) {
      const railRef = useRef(null)
      const pausedRef = useRef(false)
      const scrollToPage = (direction) => {
        const el = railRef.current
        if (!el || typeof el.scrollTo !== 'function') return
        const left = railPageOffset(railMetrics(el), direction)
        if (left !== null) el.scrollTo({ left, behavior: 'smooth' })
      }
      // 自动翻页:元素在每次到点时才从 ref 取(列表晚于挂载到达);切走 tab 即卸载,定时器随之清掉
      useEffect(() => {
        const timer = setInterval(() => {
          if (pausedRef.current || document.hidden) return
          scrollToPage(null)
        }, RAIL_TICK_MS)
        return () => clearInterval(timer)
      }, [])
      let body = null
      if (latest.status === 'loading' || latest.status === 'idle') body = h(State, { title: T('loading') }, SPINNER)
      else if (latest.status === 'error') {
        body = h(State, { title: latest.error }, h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', onClick: onRetry }, T('retry')))
      } else if (latest.items.length > 0) {
        body = h('ul', { className: 'dsh-skillhub-rail', ref: railRef, tabIndex: 0, 'aria-label': T(titleKey),
          onMouseEnter: () => { pausedRef.current = true }, onMouseLeave: () => { pausedRef.current = false },
          onFocus: () => { pausedRef.current = true }, onBlur: () => { pausedRef.current = false } },
          latest.items.map((skill) => h(RailCard, { key: `${skill.market || 'skillpie'}:${skill.normalizedName}`, skill, view: view(skill), onOpen, onInstall })))
      }
      if (!body) return null
      const nav = 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-icon'
      return h('section', { className: 'dsh-skillhub-latest', 'aria-label': T(titleKey) },
        h('div', { className: 'dsh-skillhub-rail-head' },
          h('h3', { className: 'dsh-skillhub-section-title' }, T(titleKey)),
          h('div', { className: 'dsh-skillhub-spacer' }),
          latest.items.length > 0 ? h('button', { type: 'button', className: nav, 'aria-label': T('railPrev'), title: T('railPrev'), onClick: () => scrollToPage(-1) }, ICON_BACK) : null,
          latest.items.length > 0 ? h('button', { type: 'button', className: nav, 'aria-label': T('railNext'), title: T('railNext'), onClick: () => scrollToPage(1) }, h('span', { className: 'dsh-skillhub-flip', 'aria-hidden': 'true' }, ICON_BACK)) : null),
        body)
    }

    function SkillDetailDialog({ detail, view, onInstall, onOpenSite, onClose }) {
      const dialogRef = useRef(null)
      useEffect(() => {
        dialogRef.current?.focus()
        const onKeyDown = (event) => { if (event.key === 'Escape') onClose() }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onClose])
      const skill = detail?.data
      const ready = detail?.status === 'ready' && Boolean(skill)
      // 站点与本地 SKILL.md 多为 CRLF,<pre> 会把 \r 也当成换行而出现双倍空行
      const documentText = (skill?.skillMd || '').replace(/\r\n?/g, '\n')
      let body
      if (!detail || detail.status === 'loading') body = h(State, { title: T('loading') }, SPINNER)
      else if (detail.status === 'error' || !skill) {
        body = h(State, { title: detail.error || T('errorGeneric', { error: '' }), hint: T('emptyHint') })
      } else {
        body = [
          h(MetaRow, { key: 'meta', skill, date: false, version: false }),
          skill.description ? h('div', { key: 'desc', className: 'dsh-skillhub-section' }, h('h3', { className: 'dsh-skillhub-section-title' }, T('descriptionTitle')), h('p', { className: 'dsh-skillhub-paragraph' }, skill.description)) : null,
          skill.usageInstructions ? h('div', { key: 'usage', className: 'dsh-skillhub-section' }, h('h3', { className: 'dsh-skillhub-section-title' }, T('usageTitle')), h(Markdown, { source: skill.usageInstructions })) : null,
          documentText || skill.market !== 'skillhub' ? h('div', { key: 'doc', className: 'dsh-skillhub-section' },
            h('h3', { className: 'dsh-skillhub-section-title' }, T('documentTitle')),
            documentText ? h(Markdown, { source: documentText }) : h('p', { className: 'dsh-skillhub-muted' }, T('paidHint'))) : null,
          h('dl', { key: 'facts', className: 'dsh-skillhub-facts' },
            h('dt', null, T('authorLabel')), h('dd', null, authorOf(skill) || T('unknownAuthor')),
            h('dt', null, T('categoryField')), h('dd', null, skill.category || '—'),
            skill.version?.versionNo ? [h('dt', { key: 'v' }, T('version', { version: '' }).trim()), h('dd', { key: 'vd' }, String(skill.version.versionNo))] : null,
            SIZE(skill.version?.packageSize) ? [h('dt', { key: 's' }, T('size', { size: '' }).trim()), h('dd', { key: 'sd' }, SIZE(skill.version.packageSize))] : null,
            DATE(skill.updatedAt) ? [h('dt', { key: 'u' }, T('updatedAt', { date: '' }).trim()), h('dd', { key: 'ud' }, DATE(skill.updatedAt))] : null),
        ]
      }
      return h('div', { className: 'dsh-skillhub-overlay', onClick: (event) => { if (event.target === event.currentTarget) onClose() } },
        h('div', {
          className: 'dsh-skillhub-dialog dsh-skillhub-skill-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'dsh-skillhub-skill-title',
          tabIndex: -1,
          ref: dialogRef,
          onClick: (event) => event.stopPropagation(),
        },
          h('div', { className: 'dsh-skillhub-dialog-head' },
            h('h2', { id: 'dsh-skillhub-skill-title', className: 'dsh-skillhub-dialog-title' }, ready ? skill.name : (detail?.name || '')),
            ready ? h(InvokeLabel, { skill }) : null,
            view?.purchased ? h(Tag, null, T('purchased')) : null,
            h('div', { className: 'dsh-skillhub-spacer' }),
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-icon', 'aria-label': T('dismiss'), title: T('dismiss'), onClick: onClose }, '×')),
          h('div', { className: 'dsh-skillhub-dialog-body' }, body),
          h('div', { className: 'dsh-skillhub-dialog-foot' },
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', onClick: onClose }, T('dismiss')),
            h('div', { className: 'dsh-skillhub-spacer' }),
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', onClick: () => onOpenSite('skill', detail.name) }, T('openSite')),
            ready ? h(SkillAction, { skill, view, onInstall, small: true }) : null)))
    }

    /** 已安装技能的 SKILL.md 弹窗:和技能/插件详情弹窗同一套壳子。 */
    function SkillFileDialog({ fileName, file, onClose }) {
      const dialogRef = useRef(null)
      useEffect(() => {
        dialogRef.current?.focus()
        const onKeyDown = (event) => { if (event.key === 'Escape') onClose() }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onClose])
      const current = file && file.name === fileName ? file : null
      let body
      if (!current || current.status === 'loading') body = h(State, { title: T('loading') }, SPINNER)
      else if (current.status === 'error') body = h(State, { title: current.error })
      else body = h(Markdown, { source: String(current.text || '').replace(/\r\n?/g, '\n') })
      return h('div', { className: 'dsh-skillhub-overlay', onClick: (event) => { if (event.target === event.currentTarget) onClose() } },
        h('div', {
          className: 'dsh-skillhub-dialog dsh-skillhub-skill-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'dsh-skillhub-skill-file-title',
          tabIndex: -1,
          ref: dialogRef,
          onClick: (event) => event.stopPropagation(),
        },
          h('div', { className: 'dsh-skillhub-dialog-head' },
            h('h2', { id: 'dsh-skillhub-skill-file-title', className: 'dsh-skillhub-dialog-title' }, `${fileName} · ${T('documentTitle')}`),
            h(InvokeLabel, { skill: { normalizedName: fileName } }),
            h('div', { className: 'dsh-skillhub-spacer' }),
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-icon', 'aria-label': T('dismiss'), title: T('dismiss'), onClick: onClose }, '×')),
          h('div', { className: 'dsh-skillhub-dialog-body' }, body),
          h('div', { className: 'dsh-skillhub-dialog-foot' },
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', onClick: onClose }, T('dismiss')))))
    }

    /** 「卸载」两步确认:第一下变成「确认卸载」,4 秒内再点一下才真删;点别处/超时自动复位。 */
    function UninstallButton({ skill, busy, onUninstall }) {
      const [confirming, setConfirming] = useState(false)
      const timer = useRef(null)
      useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])
      const onClick = () => {
        if (busy) return
        if (!confirming) {
          setConfirming(true)
          timer.current = setTimeout(() => { timer.current = null; setConfirming(false) }, 4000)
          return
        }
        if (timer.current) { clearTimeout(timer.current); timer.current = null }
        setConfirming(false)
        onUninstall(skill)
      }
      return h('button', {
        type: 'button',
        className: `dsh-skillhub-button dsh-skillhub-button-sm${confirming ? ' dsh-skillhub-button-danger' : ''}`,
        title: T(confirming ? 'uninstallHint' : 'uninstall'),
        disabled: busy,
        onClick,
      }, T(busy ? 'uninstalling' : confirming ? 'uninstallConfirm' : 'uninstall'))
    }

    /** 已安装技能列表:点整行看 SKILL.md;行尾是「更新」(技能派装的才有)和「卸载」。 */
    function InstalledList({ skills, busy, onOpenFile, onUpdate, onUninstall, onBack }) {
      return h('div', { className: 'dsh-skillhub' },
        h('div', { className: 'dsh-skillhub-toolbar' },
          h('span', { className: 'dsh-skillhub-title' }, T('installedTitle')),
          skills.length ? h('span', { className: 'dsh-skillhub-meta' }, T('resultCount', { n: skills.length })) : null,
          h('div', { className: 'dsh-skillhub-spacer' }),
          h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', onClick: onBack }, T('back'))),
        skills.length === 0
          ? h(State, { title: T('installedEmpty'), hint: T('installedEmptyHint') })
          : h('ul', { className: 'dsh-skillhub-cards' }, skills.map((skill) => {
            const isBusy = busy.includes(skill.normalizedName)
            const facts = [skill.category || '', DATE(skill.installedAt) ? T('updatedAt', { date: DATE(skill.installedAt) }) : '', skill.path ? `${T('pathLabel')} ${skill.path}` : ''].filter(Boolean).join(' · ')
            return h('li', { key: skill.normalizedName, className: 'dsh-skillhub-card', 'data-skill-name': skill.normalizedName },
              h('div', { className: 'dsh-skillhub-card-main' },
                h('div', { className: 'dsh-skillhub-card-title' },
                  h('div', { className: 'dsh-skillhub-card-lead' },
                    h('button', { type: 'button', className: 'dsh-skillhub-card-name', onClick: () => onOpenFile(skill), title: T('viewFile') }, skill.title || skill.normalizedName),
                    h(InvokeLabel, { skill }),
                    h(Tag, { tone: skill.managed ? 'done' : '' }, T(skill.managed ? 'managed' : 'unmanaged'))),
                  h('div', { className: 'dsh-skillhub-card-end' },
                    skill.managed ? h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', disabled: isBusy, onClick: () => onUpdate(skill) }, T(isBusy ? 'updating' : 'update')) : null,
                    h(UninstallButton, { skill, busy: isBusy, onUninstall }))),
                h('div', { className: 'dsh-skillhub-meta', title: skill.path }, facts),
                skill.description ? h('div', { className: 'dsh-skillhub-desc', title: skill.description }, skill.description) : null))
          })))
    }

    // ── tab 根组件 ─────────────────────────────────────────────────────────
    /**
     * 已登录后的账户入口:头像 + 昵称,点开一个下拉菜单(进入官网)。
     * 退出登录只保留在官网;插件面板不再提供退出入口。
     * 点外面 / Esc / 窗口失焦都会收起;Esc 收起后焦点回到触发器。
     */
    /** 发布技能弹窗:选本地技能 → 确认信息(frontmatter 自动预填)→ 发布;技能派上已有的技能不列出来(检查完成后从列表里消失)。 */
    /** 把宿主「批量检查本地技能」的结果整理成弹窗用的逐技能状态:能发布的 / 技能派上已有的 / 坏包的;没有结果的按坏包处理。 */
    function publishChecks(names, results) {
      const broken = (error) => {
        const code = error?.code
        return { status: code === 'NO_SKILL_MD' ? 'no-skill-md' : 'broken', error: code === 'NETWORK' ? T('errorNetwork') : error?.message || T('publishFailed') }
      }
      return Object.fromEntries(names.map((name) => {
        const result = results[name]
        if (!result) return [name, broken(null)]
        if (result.error) return [name, broken(result.error)]
        return [name, result.existing ? { status: 'exists', skill: result.skill, existing: result.existing } : { status: 'ready', skill: result.skill }]
      }))
    }

    function PublishDialog({ categories, skills, checks, onClose, onPublished, onNeedLogin, onOpenDetail }) {
      const [step, setStep] = useState('select') // select | form | done
      const [query, setQuery] = useState('')
      // checks:打开前就检查完的逐技能结果 normalizedName → { status: ready|exists|no-skill-md|broken, skill?, existing?, error? }
      // (「发布技能」按钮上检查,检查完才打开弹窗,所以弹窗里没有检查中状态)
      const [form, setForm] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [result, setResult] = useState(null)
      const overlayRef = useRef(null)
      const dialogRef = useRef(null)
      const closeRef = useRef(onClose)
      closeRef.current = onClose

      // Esc 关闭;遮罩上拦住滚轮,不让页面在弹窗底下跟着滚
      useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape' && !busy) { event.stopPropagation(); closeRef.current() } }
        const overlay = overlayRef.current
        const dialog = dialogRef.current
        const onWheel = (event) => { if (!dialog || !dialog.contains(event.target)) event.preventDefault() }
        document.addEventListener('keydown', onKey)
        if (overlay) overlay.addEventListener('wheel', onWheel, { passive: false })
        return () => {
          document.removeEventListener('keydown', onKey)
          if (overlay) overlay.removeEventListener('wheel', onWheel)
        }
      }, [busy])

      const pick = (skill, check) => {
        const info = check.skill
        const wanted = String(info.categoryText || '').trim().toLowerCase()
        const matched = wanted
          ? categories.find((item) => { const display = String(item.displayName || '').toLowerCase(); const name = String(item.name || '').toLowerCase(); return display === wanted || name === wanted || wanted.includes(display) || display.includes(wanted) })
          : undefined
        const fallback = categories.find((item) => item.name === 'common') ?? categories[0]
        setForm({
          name: info.normalizedName,
          slug: info.slug,
          displayName: info.displayName || info.normalizedName,
          categoryId: (matched ?? fallback)?.id ?? '',
          description: info.description || '',
          usageInstructions: '',
          isFree: true,
          price: '',
          files: info.files,
          sizeText: info.sizeText,
          excluded: (info.excluded || []).length,
        })
        setError('')
        setStep('form')
      }

      const submit = async () => {
        // 收费时价格必须是 1 ~ 9999 的整数积分(与技能派后台同一规则),不合格就地提示、不发请求
        const price = String(form.price ?? '').trim()
        const priceNumber = Number(price)
        if (!form.isFree && !(price !== '' && Number.isInteger(priceNumber) && priceNumber >= 1 && priceNumber <= 9999)) {
          setError(T('publishPriceInvalid'))
          return
        }
        setBusy(true)
        setError('')
        try {
          const data = await api('publish', { name: form.name, displayName: form.displayName, categoryId: form.categoryId, description: form.description, usageInstructions: form.usageInstructions, isFree: !!form.isFree, price: form.isFree ? null : priceNumber })
          setResult(data.result ?? null)
          setStep('done')
          onPublished(data.result ?? null)
        } catch (failure) {
          if (failure?.code === 'UNAUTHORIZED') onNeedLogin()
          else setError(failure?.code === 'NETWORK' ? T('errorNetwork') : failure?.message || T('publishFailed'))
        } finally { setBusy(false) }
      }

      const statusOf = (check) => {
        // 弹窗打开前检查就做完了;没有结果只可能是检查之后新装进来的技能,标成「未检查」而不是永远转圈
        if (!check || check.status === 'checking') return h('span', { className: 'dsh-skillhub-publish-status', title: T('publishUnchecked') }, h(Tag, null, T('publishUnchecked')))
        if (check.status === 'ready') {
          return h('span', { className: 'dsh-skillhub-publish-status' },
            h(Tag, { tone: 'done' }, T('publishReady')),
            h('span', { className: 'dsh-skillhub-muted' }, T('publishFiles', { n: check.skill.files, size: check.skill.sizeText })))
        }
        if (check.status === 'exists') {
          return h('span', { className: 'dsh-skillhub-publish-status', title: T('publishExistsBy', { name: check.existing.ownerDisplayName || T('unknownAuthor'), version: check.existing.versionNo ?? 1 }) },
            h(Tag, { tone: 'paid' }, T('publishExists')))
        }
        return h('span', { className: 'dsh-skillhub-publish-status', title: check.error || '' }, h(Tag, null, check.status === 'no-skill-md' ? T('publishNoSkillMd') : T('publishBroken')))
      }

      let content
      let foot
      if (step === 'select') {
        const needle = query.trim().toLowerCase()
        // 技能派上已存在的直接不展示
        const shown = (skill) => checks[skill.normalizedName]?.status !== 'exists'
        const visible = skills.filter((skill) => shown(skill) && (!needle
          || skill.normalizedName.toLowerCase().includes(needle)
          || String(skill.title || '').toLowerCase().includes(needle)
          || String(skill.description || '').toLowerCase().includes(needle)))
        const allPublished = skills.length > 0 && skills.every((skill) => checks[skill.normalizedName]?.status === 'exists')
        content = [h('div', { className: 'dsh-skillhub-dialog-select' },
          skills.length
            ? h('div', { className: 'dsh-skillhub-searchbox dsh-skillhub-dialog-search' }, ICON_SEARCH,
              h('input', { type: 'search', className: 'dsh-skillhub-search', value: query, placeholder: T('publishSearch'), 'aria-label': T('publishSearchLabel'), autoFocus: true, onChange: (event) => setQuery(event.target.value) }))
            : null,
          skills.length === 0
            ? h(State, { title: T('publishNoSkills') })
            : visible.length === 0
              ? h(State, { title: needle || !allPublished ? T('publishEmpty') : T('publishAllExists') })
              : h('ul', { className: 'dsh-skillhub-publish-list', role: 'list' }, visible.map((skill) => {
                const check = checks[skill.normalizedName]
                const disabled = !check || check.status !== 'ready'
                return h('li', { key: skill.normalizedName },
                  h('button', { type: 'button', className: 'dsh-skillhub-publish-row', disabled, 'aria-disabled': disabled ? 'true' : 'false', onClick: () => pick(skill, check) },
                    h('div', { className: 'dsh-skillhub-publish-main' },
                      h('div', { className: 'dsh-skillhub-publish-name' }, skill.title || skill.normalizedName, h(InvokeLabel, { skill })),
                      h('div', { className: 'dsh-skillhub-publish-desc' }, skill.description || (check?.skill ? T('publishFiles', { n: check.skill.files, size: check.skill.sizeText }) : ''))),
                    statusOf(check)))
              })))]
        foot = [h('div', { className: 'dsh-skillhub-spacer' }), h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', onClick: onClose }, T('publishCancel'))]
      } else if (step === 'form') {
        const field = (label, control, hint) => h('div', { className: 'dsh-skillhub-field' },
          label ? h('label', { className: 'dsh-skillhub-field-label' }, label) : null,
          control,
          hint ? h('div', { className: 'dsh-skillhub-field-hint' }, hint) : null)
        content = [
          field(T('publishName'),
            h('input', { className: 'dsh-skillhub-input', value: form.displayName, autoFocus: true, onChange: (event) => setForm({ ...form, displayName: event.target.value }) }),
            T('publishSlug', { slug: form.slug })),
          field(T('publishCategory'),
            h('div', { className: 'dsh-skillhub-selectbox dsh-skillhub-selectbox-field' },
              h('select', { className: 'dsh-skillhub-select', value: form.categoryId, 'aria-label': T('publishCategory'), disabled: !categories.length, onChange: (event) => setForm({ ...form, categoryId: event.target.value }) },
                categories.map((item) => h('option', { key: item.id, value: item.id }, item.displayName))),
              SELECT_CHEVRON)),
          field(T('publishDescription'),
            h('textarea', { className: 'dsh-skillhub-textarea', rows: 3, value: form.description, placeholder: T('publishDescriptionHint'), onChange: (event) => setForm({ ...form, description: event.target.value }) })),
          // 定价一行:左边分段标签「免费技能 / 付费技能」,右边价格框 + 提示(免费时是免费说明);不另加字段标签
          field(null,
            h('div', { className: 'dsh-skillhub-pricing' },
              h('div', { className: 'dsh-skillhub-segtabs', role: 'tablist', 'aria-label': T('publishPricing') },
                h('button', { type: 'button', role: 'tab', className: 'dsh-skillhub-segtab', 'aria-selected': form.isFree ? 'true' : 'false', onClick: () => setForm({ ...form, isFree: true }) }, T('publishTabFree')),
                h('button', { type: 'button', role: 'tab', className: 'dsh-skillhub-segtab', 'aria-selected': form.isFree ? 'false' : 'true', onClick: () => setForm({ ...form, isFree: false }) }, T('publishTabPaid'))),
              form.isFree
                ? h('span', { className: 'dsh-skillhub-field-hint' }, T('publishFreeHint'))
                : h('div', { className: 'dsh-skillhub-pricebox' },
                  h('input', { className: 'dsh-skillhub-input', type: 'number', min: 1, max: 9999, step: 1, inputMode: 'numeric', value: form.price, placeholder: '1 ~ 9999', 'aria-label': T('publishPrice'), onChange: (event) => setForm({ ...form, price: event.target.value }) }),
                  h('span', { className: 'dsh-skillhub-price-unit' }, T('publishPriceUnit')),
                  h('span', { className: 'dsh-skillhub-field-hint dsh-skillhub-price-hint', title: T('publishPriceHint') }, T('publishPriceHint'))))),
          field(T('publishUsage'),
            h('textarea', { className: 'dsh-skillhub-textarea', rows: 4, value: form.usageInstructions, placeholder: T('publishUsageHint'), onChange: (event) => setForm({ ...form, usageInstructions: event.target.value }) }),
            T('publishUsageHint')),
          h('div', { className: 'dsh-skillhub-field-hint' },
            T('publishFiles', { n: form.files, size: form.sizeText }),
            form.excluded ? ` · ${T('publishExcluded', { n: form.excluded })}` : '',
            ` · ${form.isFree ? T('publishPricingFree') : T('publishPaidSummary', { price: String(form.price ?? '').trim() || '?' })}`),
          error ? h('div', { className: 'dsh-skillhub-error', role: 'alert' }, error) : null,
        ]
        foot = [
          h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', disabled: busy, onClick: () => setStep('select') }, T('publishBack')),
          h('div', { className: 'dsh-skillhub-spacer' }),
          h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-primary', disabled: busy || !form.displayName.trim() || !form.description.trim(), onClick: submit },
            busy ? T('publishSubmitting') : T('publishSubmit')),
        ]
      } else {
        content = [h('div', { className: 'dsh-skillhub-dialog-done' }, T('publishDoneText', { name: result?.skill?.name ?? form.displayName, version: result?.version?.versionNo ?? 1 }))]
        foot = [
          h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', onClick: onClose }, T('publishClose')),
          h('div', { className: 'dsh-skillhub-spacer' }),
          h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-primary', onClick: () => { onClose(); onOpenDetail(result?.skill?.normalizedName) } }, T('publishView')),
        ]
      }
      const stepLabel = step === 'select' ? T('publishStepSelect') : step === 'form' ? T('publishStepForm') : T('publishStepDone')
      return h('div', { className: 'dsh-skillhub-overlay', ref: overlayRef, onMouseDown: (event) => { if (event.target === event.currentTarget && !busy) onClose() } },
        h('div', { className: 'dsh-skillhub-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dsh-skillhub-publish-title', ref: dialogRef, tabIndex: -1 },
          h('div', { className: 'dsh-skillhub-dialog-head' },
            h('h2', { id: 'dsh-skillhub-publish-title', className: 'dsh-skillhub-dialog-title' }, T('publishTitle')),
            h('span', { className: 'dsh-skillhub-dialog-step' }, stepLabel),
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-icon', 'aria-label': T('publishClose'), title: T('publishClose'), disabled: busy, onClick: onClose }, '×')),
          h('div', { className: 'dsh-skillhub-dialog-body' }, content),
          h('div', { className: 'dsh-skillhub-dialog-foot' }, foot)))
    }

    /** 插件发布弹窗:在插件端填写信息,直接提交站点插件收录接口(不再跳官网)。 */

    function countdownText(ms) {
      const total = Math.max(0, Math.ceil(ms / 1000))
      const pad = (n) => String(n).padStart(2, '0')
      const h = Math.floor(total / 3600)
      const m = Math.floor((total % 3600) / 60)
      const s = total % 60
      return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`
    }

    /** 会员权益行:「每日免费下载 20 次,智能克隆 不限次」。 */
    function quotaText(n) {
      return n === null || n === undefined ? T('payUnlimited') : T('payTimes', { n })
    }

    /**
     * 充值 / 开通会员弹窗(微信支付,不离开插件)。
     * 选档 → 宿主向站点下单 → 页内显示站点签发的支付二维码 → 轮询订单状态,PAID 即刷新账户并提示。
     * 会员档位表优先用站点 /api/membership 下发的 tiers(价格以站点为准),没拿到时退回宿主镜像;
     * 按钮文案照官网规则:未开通 → 开通;更高档 → 升级(补差价);同档 → 续费;更低档 → 禁用。
     * 关掉弹窗不取消订单:进行中的付款记在 flow(sessionStorage),条幅上留「继续付款」入口,切 tab 回来接着付。
     */
    function PayDialog({ mode, user, initialTier, onClose, onPaid, onOpenExternal, resume, onFlowChange, reason }) {
      const isMember = mode === 'member'
      // 进行中的付款既写 sessionStorage(切 tab 回来能续上)也回报给父级(条幅上留「继续付款」入口)
      const setFlowEntry = (entry) => { writeFlow(entry); onFlowChange?.(entry) }
      const [step, setStep] = useState(resume ? 'pay' : 'choose') // choose | pay
      const [packages, setPackages] = useState(null)
      const [tiers, setTiers] = useState(null)
      const [membership, setMembership] = useState(undefined) // undefined = 还没回来;null = 没有
      const [selected, setSelected] = useState(isMember ? (initialTier || 'GOLD') : 'sp100')
      const [order, setOrder] = useState(resume?.order ?? null)
      const [payState, setPayState] = useState(resume ? 'waiting' : 'idle') // idle | creating | waiting | expired | error
      const [error, setError] = useState('')
      const [qrBroken, setQrBroken] = useState(false)
      const [now, setNow] = useState(Date.now())
      const [membershipTick, setMembershipTick] = useState(0)
      const [limitedLeft, setLimitedLeft] = useState(LIMITED_PERIOD_MS)
      const dialogRef = useRef(null)
      const seq = useRef(0)
      // 「续付」只在挂载那一刻有意义:下单后父级会立刻把订单记进 flow,resume 随之变真——
      // 首轮查单的时机要看挂载时是不是续付,不能每次 effect 跑都重新读 resume(否则刚下的单会立刻查一次)
      const resumedOnMount = useRef(Boolean(resume))
      useEffect(() => () => { seq.current += 1 }, [])
      // 聚焦对话框;Esc 关闭
      useEffect(() => {
        dialogRef.current?.focus()
        const onKeyDown = (event) => { if (event.key === 'Escape') onClose() }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onClose])
      // 倒计时每秒走一格(只在等付款时)
      useEffect(() => {
        if (payState !== 'waiting' || !order?.expiresAt) return undefined
        setNow(Date.now())
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [payState, order?.expiresAt])
      // 限时倒计时每秒一格(弹窗开着才走,组件只在弹窗打开时挂载)
      useEffect(() => {
        const tick = () => {
          const elapsed = (Date.now() - LIMITED_ANCHOR) % LIMITED_PERIOD_MS
          setLimitedLeft(LIMITED_PERIOD_MS - elapsed)
        }
        tick()
        const timer = setInterval(tick, 1000)
        return () => clearInterval(timer)
      }, [])
      // 档位表:充值拿宿主镜像;会员拿站点下发的 tiers(含当前等级)
      useEffect(() => {
        let cancelled = false
        if (isMember) {
          api('membership').then((data) => {
            if (cancelled) return
            const info = data.membership
            setMembership(info ?? null)
            const list = Array.isArray(info?.tiers) ? info.tiers : []
            setTiers(list.length ? list : null)
          }).catch(() => { if (!cancelled) { setMembership(null); setTiers(null) } })
        } else {
          api('recharge-packages').then((data) => { if (!cancelled) setPackages(Array.isArray(data.packages) ? data.packages : []) }).catch(() => { if (!cancelled) setPackages([]) })
        }
        return () => { cancelled = true }
      }, [isMember, membershipTick])
      // 等付款:每 5s 查一次订单状态(照官网节奏),窗口回到前台立刻查;PAID → 刷新账户
      useEffect(() => {
        if (payState !== 'waiting' || !order) return undefined
        const orderNo = order.orderNo
        let cancelled = false
        let timer = null
        let inFlight = false
        const tick = async () => {
          if (cancelled || inFlight) return
          if (order.expiresAt && Date.now() > new Date(order.expiresAt).getTime()) {
            setFlowEntry(null); setPayState('expired'); return
          }
          inFlight = true
          let repeat = true
          try {
            const data = await api('order-status', { orderNo })
            if (cancelled) return
            if (data.status === 'PAID') {
              repeat = false
              setFlowEntry(null)
              setPayState('idle')
              onPaid(isMember ? 'member' : 'points')
              onClose()
              return
            }
            if (data.status === 'CANCELLED') { repeat = false; setFlowEntry(null); setPayState('expired') }
          } catch (failure) {
            if (!cancelled && failure.code !== 'NETWORK') { repeat = false; setFlowEntry(null); setError(failure.message); setPayState('error') }
          } finally { inFlight = false }
          if (repeat && !cancelled) timer = setTimeout(tick, PAY_TICK_MS)
        }
        const onFocus = () => { if (timer) { clearTimeout(timer); timer = null }; tick() }
        timer = setTimeout(tick, resumedOnMount.current ? 0 : 1500)
        window.addEventListener('focus', onFocus)
        return () => { cancelled = true; if (timer) clearTimeout(timer); window.removeEventListener('focus', onFocus) }
      }, [payState, order?.orderNo])
      const submit = async (tier) => {
        setError('')
        setQrBroken(false)
        setPayState('creating')
        const current = ++seq.current
        const chosenTier = tier || selected
        try {
          const data = isMember ? await api('membership-create', { tier: chosenTier }) : await api('recharge-create', { packageId: selected })
          if (current !== seq.current) return
          const entry = { type: 'pay', mode, orderNo: data.order.orderNo, order: data.order, startedAt: Date.now() }
          setFlowEntry(entry)
          setOrder(data.order)
          setPayState('waiting')
          setStep('pay')
        } catch (failure) {
          if (current !== seq.current) return
          setError(failure.code === 'NETWORK' ? T('errorNetwork') : failure.message)
          setPayState('error')
        }
      }
      const cancelOrder = async () => {
        if (order) { try { await api('order-cancel', { orderNo: order.orderNo }) } catch { /* 站点没取消成功也不影响本地放下 */ } }
        setFlowEntry(null)
        setOrder(null)
        setQrBroken(false)
        setError('')
        setPayState('idle')
        setStep('choose')
        if (isMember) setMembershipTick((n) => n + 1)
      }
      const tierRank = { GOLD: 1, PLATINUM: 2, DIAMOND: 3 }
      // 站点对没有会员的用户回 level: "NONE"(真机实测),不是 null —— 按档位表里有的才算一个等级
      const levelOf = (info) => { const key = String(info?.level ?? '').toUpperCase(); return tierRank[key] ? key : '' }
      const currentLevel = isMember && membership?.active ? levelOf(membership) : ''
      const currentPrice = currentLevel ? (tiers || []).find((item) => item.tier === currentLevel)?.price : 0
      /** 官网规则:未开通→开通;更高档→升级(补差价);同档→续费;更低档→禁用。 */
      const tierAction = (item) => {
        const price = Number(item.price) || 0
        const perYear = T('payPerYear')
        if (!currentLevel) return { text: T('payActionOpen', { price, perYear }), disabled: false }
        const diff = (tierRank[item.tier] || 0) - (tierRank[currentLevel] || 0)
        if (diff > 0) return { text: T('payActionUpgrade', { price: price - (Number(currentPrice) || 0), perYear }), disabled: false }
        if (diff === 0) return { text: T('payActionRenew', { price, perYear }), disabled: false }
        return { text: T('payActionLower'), disabled: true }
      }
      const title = isMember ? T('payMemberTitle') : T('payRechargeTitle')
      const expiresMs = order?.expiresAt ? new Date(order.expiresAt).getTime() - now : 0
      const waiting = payState === 'waiting'
      const busy = payState === 'creating'
      let content
      if (step === 'choose') {
        if (isMember) {
          const list = tiers || Object.entries(MEMBERSHIP_TIERS_FALLBACK).map(([tier, item]) => ({ tier, ...item }))
          // 权益行:照官网——每日免费下载、可免费下载的技能价格上限、推广代理(白金/钻石)
          const benefitsOf = (item) => {
            const rows = []
            const quota = item.downloadQuota
            rows.push(quota === null || quota === undefined
              ? T('payBenefitDownload', { quota: T('payUnlimited') })
              : T('payBenefitDownload', { quota: T('payTimes', { n: quota }) }))
            const limit = item.maxPrice === undefined
              ? ({ GOLD: 100, PLATINUM: 300, DIAMOND: null })[item.tier]
              : item.maxPrice
            rows.push(limit === null || limit === undefined
              ? T('payBenefitAllPrice')
              : T('payBenefitMaxPrice', { price: limit }))
            if (item.agentGrant) rows.push(T('payBenefitAgent'))
            return rows
          }
          // 站点没回额度字段时不显示用量行(别把 undefined 当成「不限次」)
          const quotaKnown = membership && membership.downloadQuota !== undefined
          const memberUsage = quotaKnown
            ? membership.downloadQuota === null
              ? T('payUsageUnlimited')
              : T('payUsage', { used: Number(membership.downloadUsedToday) || 0, quota: membership.downloadQuota })
            : ''
          const usageFull = quotaKnown && membership.downloadQuota !== null && Number(membership.downloadUsedToday) >= Number(membership.downloadQuota)
          const hasLevel = Boolean(membership && String(membership.level ?? '') !== '' && String(membership.level ?? '').toUpperCase() !== 'NONE')
          content = [
            h('h2', { id: 'dsh-skillhub-pay-title', className: 'dsh-skillhub-member-title' },
              h('span', { className: 'dsh-skillhub-member-title-lead' }, T('payMemberTitleLead')),
              T('payMemberTitleTail')),
            h('p', { className: 'dsh-skillhub-member-subtitle' }, T('payMemberSubtitle')),
            isMember && reason === 'download_limit' ? h('div', { className: 'dsh-skillhub-pay-limit', role: 'status' }, T('payLimitReason')) : null,
            membership === undefined
              ? h('p', { className: 'dsh-skillhub-member-usage' }, SPINNER, T('payLoading'))
              : memberUsage
                ? h('p', { className: `dsh-skillhub-member-usage${usageFull ? ' dsh-skillhub-member-usage--full' : ''}` }, memberUsage)
                : null,
            // 已开通/已过期的档位状态条:照官网的灰底小条
            hasLevel
              ? h('div', { className: 'dsh-skillhub-member-current' },
                  h('span', { className: 'dsh-skillhub-member-current-name' },
                    h('span', { className: `dsh-skillhub-member-crown-wrap dsh-skillhub-member-tier--${String(membership.level).toLowerCase()}` }, ICON_MEMBER_CROWN),
                    membership.label || membership.level,
                    membership.active ? null : h('span', { className: 'dsh-skillhub-member-expired' }, T('payExpiredTag'))),
                  h('span', { className: 'dsh-skillhub-member-current-date' },
                    membership.expiresAt ? T('payValidUntil', { date: new Date(membership.expiresAt).toLocaleDateString() }) : ''))
              : null,
            // 普通会员对比卡(灰色,不可购买);常驻渲染,会员状态回来前先不带「当前档位」徽标
            h('div', { className: 'dsh-skillhub-member-card dsh-skillhub-member-card--normal' },
              h('div', { className: 'dsh-skillhub-member-card-main' },
                h('div', { className: 'dsh-skillhub-member-card-head' },
                  h('span', { className: 'dsh-skillhub-member-crown-wrap dsh-skillhub-member-tier--normal' }, ICON_MEMBER_CROWN),
                  h('span', { className: 'dsh-skillhub-member-card-name' }, T('payNormalMember')),
                  membership !== undefined && !currentLevel ? h('span', { className: 'dsh-skillhub-member-current-badge' }, T('payCurrentTierBadge')) : null),
                h('div', { className: 'dsh-skillhub-member-benefit dsh-skillhub-member-benefit--off' }, ICON_BENEFIT_CROSS, T('payFreeQuota'))),
              h('div', { className: 'dsh-skillhub-member-card-side' },
                h('span', { className: 'dsh-skillhub-member-free' }, T('payFreePrice')))),
            h('div', { className: 'dsh-skillhub-member-list', role: 'radiogroup', 'aria-label': title },
              list.map((item) => {
                const rank = tierRank[item.tier] || 0
                const action = tierAction(item)
                const active = selected === item.tier || (!selected && rank === 1)
                const tierKey = String(item.tier || '').toLowerCase()
                const isCurrent = currentLevel === item.tier
                return h('div', {
                  key: item.tier,
                  className: `dsh-skillhub-member-card dsh-skillhub-member-tier--${tierKey}${active ? ' dsh-skillhub-member-card--active' : ''}`,
                  role: 'radio',
                  'aria-checked': active ? 'true' : 'false',
                  'data-tier': item.tier,
                  tabIndex: 0,
                  onClick: () => setSelected(item.tier),
                  onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelected(item.tier) } },
                },
                  h('div', { className: 'dsh-skillhub-member-card-main' },
                    h('div', { className: 'dsh-skillhub-member-card-head' },
                      h('span', { className: 'dsh-skillhub-member-crown-wrap' }, ICON_MEMBER_CROWN),
                      h('span', { className: 'dsh-skillhub-member-card-name' }, item.label || item.tier),
                      isCurrent ? h('span', { className: 'dsh-skillhub-member-current-badge dsh-skillhub-member-current-badge--tier' }, T('payTierCurrent')) : null),
                    benefitsOf(item).map((line, index) => h('div', { key: index, className: 'dsh-skillhub-member-benefit' }, ICON_BENEFIT_CHECK, line))),
                  h('div', { className: 'dsh-skillhub-member-card-side' },
                    Number(item.originalPrice) > Number(item.price)
                      ? h('span', { className: 'dsh-skillhub-member-original' }, T('payOriginalPrefix'), h('s', null, `¥${Number(item.originalPrice)}${T('payPerYear')}`))
                      : null,
                    h('div', { className: 'dsh-skillhub-member-price-line' },
                      Number(item.originalPrice) > Number(item.price)
                        ? h('span', { className: 'dsh-skillhub-member-limited' }, T('payLimitedBadge'))
                        : null,
                      h('span', { className: 'dsh-skillhub-member-price' }, `¥${Number(item.price) || 0}`, h('small', null, T('payPerYear')))),
                    h('button', {
                      type: 'button',
                      className: 'dsh-skillhub-member-buy',
                      disabled: action.disabled || busy,
                      onClick: (event) => { event?.stopPropagation?.(); setSelected(item.tier); submit(item.tier) },
                    }, busy && selected === item.tier ? SPINNER : action.text)))
              })),
            error ? h('div', { className: 'dsh-skillhub-error', role: 'alert' }, error) : null,
            h('div', { className: 'dsh-skillhub-member-countdown', role: 'timer' }, T('payLimitedCountdown', { time: limitedCountdownText(limitedLeft) })),
          ]
        } else {
          // 积分充值选档页照官网弹窗(不要「派点付」切换页):居中标题 + 当前积分胶囊 + 3 列档位卡
          // (赠积分橙标/最划算红标/选中蓝框打勾/底部性价比进度条)+ 应付金额与立即支付卡 + 底部三项保障
          const list = packages || []
          const chosenPkg = list.find((pkg) => pkg.id === selected) || list[0] || null
          const barPercent = (pkg) => {
            const perYuan = Number(pkg.price) > 0 ? Number(pkg.points) / Number(pkg.price) : 10
            return Math.min(100, Math.max(10, ((perYuan - 10) / (12.5 - 10)) * 90 + 10))
          }
          content = [
            h('h2', { id: 'dsh-skillhub-pay-title', className: 'dsh-skillhub-recharge-title' },
              h('span', { className: 'dsh-skillhub-recharge-title-lead' }, T('payRechargeTitleLead')),
              T('payRechargeTitleTail')),
            h('div', { className: 'dsh-skillhub-recharge-balance' },
              h('span', { className: 'dsh-skillhub-recharge-point-icon dsh-skillhub-recharge-point-icon--lg' }, ICON_POINTS),
              h('span', { className: 'dsh-skillhub-recharge-balance-label' }, T('payRechargeBalanceLabel')),
              h('span', { className: 'dsh-skillhub-recharge-balance-value' }, String(Number(user?.skillPoints) || 0))),
          ]
          if (packages === null) {
            content.push(h('p', { className: 'dsh-skillhub-muted dsh-skillhub-recharge-loading' }, SPINNER, T('payLoading')))
          } else if (list.length === 0) {
            content.push(h('p', { className: 'dsh-skillhub-muted dsh-skillhub-recharge-loading' }, T('errorNetwork')))
          } else {
            content.push(
              h('div', { className: 'dsh-skillhub-recharge-grid', role: 'radiogroup', 'aria-label': title },
                list.map((pkg) => {
                  const active = chosenPkg?.id === pkg.id
                  return h('div', {
                    key: pkg.id,
                    className: `dsh-skillhub-recharge-pkg${active ? ' dsh-skillhub-recharge-pkg--selected' : ''}`,
                    role: 'radio',
                    'aria-checked': active ? 'true' : 'false',
                    'data-package': pkg.id,
                    tabIndex: 0,
                    onClick: () => setSelected(pkg.id),
                    onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelected(pkg.id) } },
                  },
                    pkg.bonus > 0 ? h('span', { className: 'dsh-skillhub-recharge-pkg-badge dsh-skillhub-recharge-pkg-badge--bonus' }, T('payRechargeBonusTag', { bonus: String(pkg.bonus) })) : null,
                    pkg.badge && !active ? h('span', { className: 'dsh-skillhub-recharge-pkg-badge dsh-skillhub-recharge-pkg-badge--badge' }, pkg.badge) : null,
                    active ? h('span', { className: 'dsh-skillhub-recharge-pkg-check' }, ICON_BENEFIT_CHECK) : null,
                    h('span', { className: 'dsh-skillhub-recharge-pkg-points' },
                      h('span', { className: 'dsh-skillhub-recharge-point-icon dsh-skillhub-recharge-point-icon--md' }, ICON_POINTS),
                      String(pkg.points)),
                    h('span', { className: 'dsh-skillhub-recharge-pkg-price' }, `¥${pkg.price}`),
                    h('span', { className: 'dsh-skillhub-recharge-pkg-bar' },
                      h('span', { className: 'dsh-skillhub-recharge-pkg-bar-fill', style: { width: `${barPercent(pkg)}%` } })))
                })),
              h('div', { className: 'dsh-skillhub-recharge-paycard' },
                h('div', { className: 'dsh-skillhub-recharge-due-row' },
                  h('div', { className: 'dsh-skillhub-recharge-due-wrap' },
                    h('div', { className: 'dsh-skillhub-recharge-due-label' }, T('payRechargeDue')),
                    h('div', { className: 'dsh-skillhub-recharge-due' }, h('span', null, '¥'), String(chosenPkg.price))),
                  h('div', { className: 'dsh-skillhub-recharge-gain-wrap' },
                    h('span', { className: 'dsh-skillhub-recharge-gain' },
                      h('span', { className: 'dsh-skillhub-recharge-point-icon dsh-skillhub-recharge-point-icon--sm' }, ICON_POINTS),
                      T('payRechargeGain', { points: String(chosenPkg.points) })),
                    chosenPkg.bonus > 0 ? h('span', { className: 'dsh-skillhub-recharge-bonus-note' }, T('payRechargeBonusNote', { bonus: String(chosenPkg.bonus) })) : null)),
                error ? h('div', { className: 'dsh-skillhub-error', role: 'alert' }, error) : null,
                h('button', {
                  type: 'button',
                  className: 'dsh-skillhub-recharge-pay-btn',
                  disabled: busy,
                  'aria-busy': busy ? 'true' : 'false',
                  onClick: () => submit(),
                }, busy ? SPINNER : null, busy ? T('payRechargePaying') : T('payRechargePayNow')),
                h('div', { className: 'dsh-skillhub-recharge-auto' }, ICON_INFO, T('payRechargeAuto'))),
              h('div', { className: 'dsh-skillhub-recharge-assurance' },
                h('span', { className: 'dsh-skillhub-recharge-assurance-item' }, ICON_SHIELD, T('payRechargeSafe')),
                h('span', { className: 'dsh-skillhub-recharge-assurance-item' }, ICON_CLOCK, T('payRechargeInstant')),
                h('span', { className: 'dsh-skillhub-recharge-assurance-item' }, ICON_STAR, T('payRechargeNeverExpire'))))
          }
        }
      } else {
        // 付款页:码在左,右栏照官网 pay 页的层级(标题 → 大号金额 → 说明 → 状态 → 操作,文字居左);
        // 图加载不出来(CSP 挡了跨源图片)就给「在浏览器打开支付页」
        content = [
          order
            ? h('div', { className: 'dsh-skillhub-pay' },
                // 二维码卡片必须是纯白底:与网关 SVG 自带的 <rect fill="white"> 同色,深色主题下也不例外(白底是扫码媒体的物理要求,不是装饰色;
                // 主题里没有「恒为纯白」的 token——brand-primary-invert 在深色下是 #f9fafb、浅色下是黑色——所以这个颜色写在 inline style 里,不进样式表)
                h('div', { className: 'dsh-skillhub-pay-qr', style: { background: '#fff' } },
                  order.payQrcodeUrl && !qrBroken
                    ? h('img', { className: 'dsh-skillhub-pay-qr-img', src: order.payQrcodeUrl, alt: T('payScanTitle'), referrerPolicy: 'no-referrer', onError: () => setQrBroken(true) })
                    : h('div', { className: 'dsh-skillhub-pay-qr-fallback' }, T('payQrBroken'))),
                h('div', { className: 'dsh-skillhub-pay-meta' },
                  h('p', { className: 'dsh-skillhub-muted' }, T('payScanTitle')),
                  h('div', { className: 'dsh-skillhub-pay-amount' }, `¥${order.amount}`),
                  isMember
                    ? h('p', { className: 'dsh-skillhub-pay-gain' }, T('payScanGainMember', { label: order.tierLabel || order.tier || '' }))
                    : h('p', { className: 'dsh-skillhub-pay-gain' }, order.bonus > 0 ? T('payScanGainBonus', { points: count(order.points), bonus: count(order.bonus) }) : T('payScanGain', { points: count(order.points) })),
                  h('p', { className: 'dsh-skillhub-pay-scan' }, T('payScanDone')),
                  waiting
                    ? h('div', { className: 'dsh-skillhub-pay-status' }, SPINNER, T('payWaiting'))
                    : h('div', { className: 'dsh-skillhub-pay-status' }, T('payScanHint')),
                  h('div', { className: 'dsh-skillhub-pay-order' }, expiresMs > 0 ? `${order.orderNo} · ${T('payExpiresIn', { time: countdownText(expiresMs) })}` : order.orderNo),
                  payState === 'expired'
                    ? h('div', { className: 'dsh-skillhub-error', role: 'alert' }, T('payExpired'))
                    : payState === 'error'
                      ? h('div', { className: 'dsh-skillhub-error', role: 'alert' }, error)
                      : null,
                  h('div', { className: 'dsh-skillhub-pay-actions' },
                    order.payUrl
                      ? h('button', { type: 'button', className: 'dsh-skillhub-button', onClick: () => onOpenExternal(order.payUrl) }, T('payOpenBrowser'))
                      : null,
                    h('button', { type: 'button', className: 'dsh-skillhub-button', onClick: cancelOrder }, T('payCancel')))))
            : h('p', { className: 'dsh-skillhub-muted' }, SPINNER, T('payLoading')),
        ]
      }
      // 会员/充值选档页都照官网弹窗:居中标题、右上角圆形关闭、无标准头与底部按钮
      const memberChoose = isMember && step === 'choose'
      const rechargeChoose = !isMember && step === 'choose'
      const foot = [
        ...(isMember
          ? [h('span', { className: 'dsh-skillhub-pay-limited', role: 'timer' }, T('payLimitedCountdown', { time: limitedCountdownText(limitedLeft) }))]
          : []),
        h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', onClick: onClose }, step === 'pay' ? T('payLater') : T('dismiss')),
        h('div', { className: 'dsh-skillhub-spacer' }),
      ]
      if (step === 'pay' && waiting) {
        foot.push(h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-primary', onClick: () => { if (order) { setFlowEntry({ type: 'pay', mode, orderNo: order.orderNo, order, startedAt: Date.now() }); onClose() } } }, T('payKeepWaiting')))
      }
      const dialogVariant = memberChoose ? ' dsh-skillhub-dialog--member' : rechargeChoose ? ' dsh-skillhub-dialog--recharge' : ''
      const bodyVariant = memberChoose ? ' dsh-skillhub-member-body' : rechargeChoose ? ' dsh-skillhub-recharge-body' : ''
      return h('div', { className: 'dsh-skillhub-overlay', onMouseDown: (event) => { if (event.target === event.currentTarget && !busy) onClose() } },
        h('div', { className: `dsh-skillhub-dialog${dialogVariant}`, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dsh-skillhub-pay-title', ref: dialogRef, tabIndex: -1 },
          memberChoose
            ? h('button', { type: 'button', className: 'dsh-skillhub-member-close', 'aria-label': T('dismiss'), title: T('dismiss'), disabled: busy, onClick: onClose }, '×')
            : rechargeChoose
              ? h('button', { type: 'button', className: 'dsh-skillhub-recharge-close', 'aria-label': T('dismiss'), title: T('dismiss'), disabled: busy, onClick: onClose }, '×')
              : h('div', { className: 'dsh-skillhub-dialog-head' },
                  h('h2', { id: 'dsh-skillhub-pay-title', className: 'dsh-skillhub-dialog-title' }, title),
                  h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-icon', 'aria-label': T('dismiss'), title: T('dismiss'), disabled: busy, onClick: onClose }, '×')),
          h('div', { className: `dsh-skillhub-dialog-body${bodyVariant}` }, content),
          memberChoose || rechargeChoose ? null : h('div', { className: 'dsh-skillhub-dialog-foot' }, foot)))
    }

    /** 会员档位高低(与 PayDialog 同序),用来判断「当前会员是否已覆盖这个技能」。 */
    const TIER_RANK = { GOLD: 1, PLATINUM: 2, DIAMOND: 3 }

    /**
     * 解锁付费技能的确认弹窗(照官网 PurchaseConfirmDialog 的结构,全程不离开插件):
     * 灰卡「技能名称 / 消耗 N 积分」→ 余额块(当前余额 / 购后余额,不够时红底并引导充值)→ 会员引导条 →「确认解锁」。
     * 「确认解锁」调宿主 purchase:扣积分并安装一次完成(会员覆盖的技能走不到这里——面板先试装过)。
     * 本地余额是旧的、站点扣款时才发现不够:按站点回的余额算差额并重取账户。
     */
    function UnlockDialog({ skill, user, onClose, onDone, onRefresh, onNeedLogin, onOpenPay }) {
      const price = Number(skill?.price) || 0
      const balance = Number.isFinite(user?.skillPoints) ? Math.trunc(user.skillPoints) : null
      const after = balance === null ? null : balance - price
      const short = after !== null && after < 0
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [shortBy, setShortBy] = useState(null) // 站点扣款时才发现余额不够:差额(null = 没发生)
      const [memberPick, setMemberPick] = useState(null) // { tier, label }:能覆盖此技能的最低会员档;null = 不引导
      const dialogRef = useRef(null)
      const seq = useRef(0)
      useEffect(() => () => { seq.current += 1 }, [])
      // 聚焦对话框;Esc 关闭
      useEffect(() => {
        dialogRef.current?.focus()
        const onKeyDown = (event) => { if (event.key === 'Escape' && !busy) onClose() }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onClose, busy])
      // 会员引导:档位表里找「能覆盖此价格、且比当前会员高」的最低档;当前会员已覆盖(或拿不到档位表)就不引导
      useEffect(() => {
        let cancelled = false
        api('membership').then((data) => {
          if (cancelled) return
          const info = data.membership
          const level = String(info?.level ?? '').toUpperCase()
          const current = info?.active && TIER_RANK[level] ? TIER_RANK[level] : 0
          const covered = level === 'DIAMOND' || (info?.maxPrice !== null && info?.maxPrice !== undefined && Number(info.maxPrice) >= price)
          const list = Array.isArray(info?.tiers) ? info.tiers : []
          const pick = list
            .filter((tier) => (tier.maxPrice === null || tier.maxPrice === undefined || Number(tier.maxPrice) >= price) && (TIER_RANK[tier.tier] || 0) > current)
            .sort((a, b) => (TIER_RANK[a.tier] || 0) - (TIER_RANK[b.tier] || 0))[0]
          if (!(current && covered)) setMemberPick(pick ? { tier: pick.tier, label: pick.label || MEMBERSHIP_TIERS_FALLBACK[pick.tier]?.label || pick.tier, price: Number(pick.price) || MEMBERSHIP_TIERS_FALLBACK[pick.tier]?.price || 49 } : null)
        }).catch(() => { if (!cancelled) setMemberPick(null) })
        return () => { cancelled = true }
      }, [price])

      const confirm = async () => {
        if (busy || short) return
        setBusy(true)
        setError('')
        const token = seq.current
        try {
          const data = await api('purchase', { id: skill.id, name: skill.normalizedName })
          if (token !== seq.current) return
          onDone(data, skill)
        } catch (failure) {
          if (token !== seq.current) return
          if (failure.code === 'INSUFFICIENT_BALANCE') {
            const latest = typeof failure.balance === 'number' ? failure.balance : balance
            setShortBy(Math.max(price - (latest ?? 0), 0))
            onRefresh()
          } else if (failure.code === 'UNAUTHORIZED') onNeedLogin()
          else setError(failure.code === 'NETWORK' ? T('errorNetwork') : T('buyFailed', { error: failure.message }))
        } finally {
          if (token === seq.current) setBusy(false)
        }
      }

      const points = (value) => h('span', { className: 'dsh-skillhub-buy-value' }, ICON_POINTS, value)
      const row = (label, value) => h('div', { className: 'dsh-skillhub-buy-row' }, h('span', null, label), value)
      const walletShort = short || shortBy !== null
      return h('div', { className: 'dsh-skillhub-overlay', onMouseDown: (event) => { if (event.target === event.currentTarget && !busy) onClose() } },
        h('div', { className: 'dsh-skillhub-dialog dsh-skillhub-dialog--sm', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dsh-skillhub-buy-title', ref: dialogRef, tabIndex: -1 },
          h('div', { className: 'dsh-skillhub-dialog-head' },
            h('h2', { id: 'dsh-skillhub-buy-title', className: 'dsh-skillhub-dialog-title' }, T('buyTitle')),
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-icon', 'aria-label': T('dismiss'), title: T('dismiss'), disabled: busy, onClick: onClose }, '×')),
          h('div', { className: 'dsh-skillhub-dialog-body' },
            h('div', { className: 'dsh-skillhub-buy' },
              h('div', { className: 'dsh-skillhub-buy-card' },
                row(T('buySkillLabel'), h('span', { className: 'dsh-skillhub-buy-value' }, skill.name)),
                h('div', { className: 'dsh-skillhub-buy-divider' }),
                row(T('buyCostLabel'), h('span', { className: 'dsh-skillhub-buy-value dsh-skillhub-buy-cost' }, ICON_POINTS, count(price), T('buyPointsUnit')))),
              h('div', { className: `dsh-skillhub-buy-wallet${walletShort ? ' dsh-skillhub-buy-wallet--short' : ''}` },
                row(T('buyBalanceLabel'), points(balance === null ? '—' : count(balance))),
                row(T('buyAfterLabel'), points(after === null || short ? '—' : count(after))),
                walletShort ? row(T('buyShortBy', { n: count(short ? price - balance : shortBy) })) : null),
              memberPick ? h('div', { className: 'dsh-skillhub-buy-member' },
                h('span', null, T('buyMemberHint', { tier: memberPick.label, price: memberPick.price }))) : null,
              error ? h('div', { className: 'dsh-skillhub-error', role: 'alert' }, error) : null)),
          h('div', { className: 'dsh-skillhub-dialog-foot' },
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', disabled: busy, onClick: onClose }, T('cancel')),
            h('div', { className: 'dsh-skillhub-spacer' }),
            walletShort ? h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', disabled: busy, onClick: () => onOpenPay('points') }, T('buyRecharge')) : null,
            memberPick && !walletShort ? h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', disabled: busy, onClick: confirm }, busy ? SPINNER : T('buyUsePoints', { price: count(price) })) : null,
            memberPick
              ? h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-primary', disabled: busy, onClick: () => onOpenPay('member', memberPick.tier) }, T('buyMemberPrimary', { tier: memberPick.label, price: memberPick.price }))
              : h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-primary', disabled: busy || short, 'aria-busy': busy ? 'true' : 'false', onClick: confirm },
                busy ? SPINNER : null, busy ? T('buyConfirming') : T('buyConfirm')))))
    }

    /** 全局浮层宿主:订阅工厂闭包里的目标,有目标就渲染快捷弹窗(同一时刻最多一个)。 */
    function SkillmaketOverlayHost() {
      const [target, setTarget] = useState(overlayTarget)
      const [starOpen, setStarOpen] = useState(starGuideOpen)
      useEffect(() => {
        const sync = () => { setTarget(overlayTarget); setStarOpen(starGuideOpen) }
        overlayListeners.add(sync)
        return () => overlayListeners.delete(sync)
      }, [])
      if (!target && !starOpen) return null
      return [
        target ? h(QuickSkillDialog, { key: `quick-${target.market || 'skillpie'}-${target.normalizedName}`, skill: target, onClose: closeSkillOverlay }) : null,
        starOpen ? h(StarGuideDialog, { key: 'star-guide', onClose: closeStarGuide }) : null,
      ]
    }

    /**
     * 斜杠菜单点开的技能详情弹窗:看简介/作者/价格,就地安装;付费技能接着弹解锁确认(扣积分)。
     * 配对登录和充值的界面都在插件 tab 里,这里不重复做:没登录/积分不足时给指路提示。
     */
    function QuickSkillDialog({ skill: target, onClose }) {
      const [info, setInfo] = useState(null)
      const [error, setError] = useState('')
      // 登录态/积分先用首屏缓存顶上(主面板挂载时已写入),api('me') 回来再校准
      const [user, setUser] = useState(() => {
        try {
          const parsed = JSON.parse(sessionStorage.getItem(STORAGE_ME) || 'null')
          return parsed && typeof parsed === 'object' && parsed.user ? { user: parsed.user, expiresAt: parsed.expiresAt ?? null, loggedInAt: parsed.loggedInAt ?? null } : null
        } catch { return null }
      })
      const [userLoaded, setUserLoaded] = useState(false)
      const [busy, setBusy] = useState(false)
      const [done, setDone] = useState(false)
      const [unlock, setUnlock] = useState(null)
      const [pay, setPay] = useState(null) // 快捷弹窗内的付款:null | { mode, tier }
      const dialogRef = useRef(null)
      const installedCountRef = useRef(null)
      // 聚焦对话框;Esc 关闭
      useEffect(() => {
        dialogRef.current?.focus()
        const onKeyDown = (event) => { if (event.key === 'Escape' && !busy) onClose() }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onClose, busy])
      // 详情 / 登录态 / 本机是否已装(detail 自带 installed,一次拿齐)
      useEffect(() => {
        let cancelled = false
        const detailPayload = target.market === 'skillhub'
          ? { market: 'skillhub', slug: target.slug || target.normalizedName, ...(target.namespace ? { namespace: target.namespace } : {}) }
          : { name: target.normalizedName }
        api('detail', detailPayload)
          .then((data) => { if (!cancelled) setInfo(data.detail || null) })
          .catch(() => { /* 详情拿不到就只显示名字和按钮 */ })
        api('me')
          .then((data) => { if (!cancelled) { const account = data.user ? data : null; try { if (account) sessionStorage.setItem(STORAGE_ME, JSON.stringify({ at: Date.now(), user: account.user, expiresAt: account.expiresAt ?? null, loggedInAt: account.loggedInAt ?? null })) } catch { /* 存不下就算了 */ } setUser(account); setUserLoaded(true) } })
          .catch(() => { if (!cancelled) setUserLoaded(true) })
        api('installed')
          .then((data) => { if (!cancelled) installedCountRef.current = Array.isArray(data.skills) ? data.skills.length : 0 })
          .catch(() => { if (!cancelled) installedCountRef.current = -1 })
        return () => { cancelled = true }
      }, [target.normalizedName, target.market, target.slug, target.namespace])
      // 装好停一拍再自动关,让用户看到「安装成功」(Star 引导会延迟 2 秒在浮层里自己弹)
      useEffect(() => {
        if (!done) return undefined
        const timer = setTimeout(() => { onClose() }, 1400)
        return () => clearTimeout(timer)
      }, [done, onClose])

      const install = async () => {
        if (busy || done) return
        setBusy(true)
        setError('')
        try {
          if (installedCountRef.current === null) {
            installedCountRef.current = await api('installed')
              .then((data) => (Array.isArray(data.skills) ? data.skills.length : 0))
              .catch(() => -1)
          }
          const installPayload = { name: target.normalizedName }
          if (target.market === 'skillhub') {
            installPayload.market = 'skillhub'
            installPayload.slug = target.slug || target.normalizedName
            if (target.namespace) installPayload.namespace = target.namespace
          }
          const data = await api('install', installPayload)
          installedNamesPromise = null // 名单变了,斜杠候选下次重取
          maybeAutoOpenStarGuide(data.result, installedCountRef.current)
          setDone(true)
        } catch (failure) {
          if (failure.code === 'NEED_PURCHASE') {
            // 账户没回来先等它,别把已登录用户赶去登录
            const account = userLoaded ? user : await api('me').then((data) => (data.user ? data : null)).catch(() => null)
            if (account) setUnlock({ normalizedName: target.normalizedName, name: (info && info.name) || target.name, id: info && info.id, price: (info && Number(info.price)) || 0 })
            else setError(T('quickNeedLogin'))
          } else if (failure.code === 'UNAUTHORIZED') setError(T('quickNeedLogin'))
          else setError(failure.code === 'NETWORK' ? T('errorNetwork') : T('errorGeneric', { error: failure.message }))
        } finally { setBusy(false) }
      }

      if (unlock) {
        return h(UnlockDialog, {
          skill: unlock,
          user,
          onClose: () => setUnlock(null),
          onDone: (data) => { setUnlock(null); installedNamesPromise = null; maybeAutoOpenStarGuide(data.result, installedCountRef.current); setDone(true) },
          onRefresh: () => { api('me').then((data) => setUser(data.user ? data : null)).catch(() => {}) },
          onNeedLogin: () => { setUnlock(null); setError(T('quickNeedLogin')) },
          onOpenPay: (mode, tier) => { setUnlock(null); setPay({ mode, tier: tier || null }) },
        })
      }
      if (pay) {
        return h(PayDialog, {
          key: `quick-pay-${pay.mode}`,
          mode: pay.mode,
          user: user?.user ?? null,
          initialTier: pay.tier,
          reason: pay.mode === 'member' ? 'unlock_member' : null,
          onClose: () => setPay(null),
          onOpenExternal: (url) => { api('open-url', { url }).catch(() => {}) },
          onPaid: () => {
            setPay(null)
            setUnlock(null)
            api('me').then((data) => { setUser(data.user ? data : null) }).catch(() => {})
          },
        })
      }

      const name = (info && info.name) || target.name
      const paid = info ? !info.isFree && Number(info.price) > 0 : false
      const installed = Boolean(info && info.installed)
      const description = (info && ((info.version && info.version.description) || info.description)) || ''
      return h('div', { className: 'dsh-skillhub-overlay', onMouseDown: (event) => { if (event.target === event.currentTarget && !busy) onClose() } },
        h('div', { className: 'dsh-skillhub-dialog dsh-skillhub-dialog--sm', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dsh-skillhub-quick-title', ref: dialogRef, tabIndex: -1 },
          h('div', { className: 'dsh-skillhub-dialog-head' },
            h('h2', { id: 'dsh-skillhub-quick-title', className: 'dsh-skillhub-dialog-title' }, name),
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-icon', 'aria-label': T('dismiss'), title: T('dismiss'), disabled: busy, onClick: onClose }, '×')),
          h('div', { className: 'dsh-skillhub-dialog-body' },
            info ? h(MetaRow, { skill: info, date: false }) : null,
            paid ? h('div', null, h(Tag, { tone: 'warn' }, ICON_UNLOCK, T('unlockInstall', { price: PRICE(info.price) }))) : null,
            description ? h('p', { className: 'dsh-skillhub-quick-desc' }, description) : null,
            error ? h('div', { className: 'dsh-skillhub-error', role: 'alert' }, error) : null,
            done ? h('div', { className: 'dsh-skillhub-dialog-done' }, T('quickInstalledDone')) : null),
          h('div', { className: 'dsh-skillhub-dialog-foot' },
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', disabled: busy, onClick: onClose }, T('dismiss')),
            h('div', { className: 'dsh-skillhub-spacer' }),
            installed
              ? h(Tag, { tone: 'done' }, T('installedTag'))
              : h('button', {
                  type: 'button',
                  className: 'dsh-skillhub-button dsh-skillhub-button-primary',
                  disabled: busy || done || (!info && !error),
                  'aria-busy': busy ? 'true' : 'false',
                  onClick: install,
                }, busy ? SPINNER : null, done ? T('installedTag') : paid ? [ICON_UNLOCK, T('unlockInstall', { price: PRICE((info && info.price) || 0) })] : T(busy ? 'installing' : 'install')))))
    }


    /**
     * 账户区:「会员」「积分」两个入口(照官网头部)+ 头像昵称下拉。
     * 两个入口都打开官网:会员 → 官网首页(高级会员弹窗);积分 → 官网首页(积分充值弹窗)。站点没有这两个弹窗的直达地址,
     * 都是首页上的状态弹窗,只能落到首页。积分数来自 /api/user/me 的 skillPoints;没登录/没拿到时只显示「积分」不显示数字。
     */
    /** 本地自然日比较:官网按 lastCheckInDate 判断今天是否已签到。 */
    function checkedInToday(value) {
      if (!value) return false
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return false
      return date.toDateString() === new Date().toDateString()
    }

    /** GitHub Star 引导弹窗:先在插件内讲清步骤,由用户自己点「去 GitHub 点 Star」再打开系统浏览器。 */
    function StarGuideDialog({ onClose }) {
      const dialogRef = useRef(null)
      useEffect(() => {
        dialogRef.current?.focus()
        const onKeyDown = (event) => { if (event.key === 'Escape') onClose() }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onClose])
      return h('div', { className: 'dsh-skillhub-overlay', onClick: onClose },
        h('div', {
          className: 'dsh-skillhub-dialog dsh-skillhub-dialog--sm dsh-skillhub-star-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'dsh-skillhub-star-title',
          tabIndex: -1,
          ref: dialogRef,
          onClick: (event) => event.stopPropagation(),
        },
          h('div', { className: 'dsh-skillhub-dialog-head' },
            h('h2', { id: 'dsh-skillhub-star-title', className: 'dsh-skillhub-dialog-title' }, T('starTitle'))),
          h('button', { type: 'button', className: 'dsh-skillhub-star-close', 'aria-label': T('dismiss'), title: T('dismiss'), onClick: onClose }, '×'),
          h('div', { className: 'dsh-skillhub-dialog-body' },
            h('div', { className: 'dsh-skillhub-star-lead' },
              h('span', { className: 'dsh-skillhub-star-badge' }, ICON_GITHUB),
              h('p', { style: { margin: 0 } }, T('starLead'))),
            h('ol', { className: 'dsh-skillhub-star-steps' },
              h('li', { className: 'dsh-skillhub-star-step' },
                h('span', { className: 'dsh-skillhub-star-num' }, '1'),
                h('span', null, T('starStep1'))),
              h('li', { className: 'dsh-skillhub-star-step' },
                h('span', { className: 'dsh-skillhub-star-num' }, '2'),
                h('span', null, T('starStep2')))),
            h('p', { className: 'dsh-skillhub-star-note' }, T('starNote'))),
          h('div', { className: 'dsh-skillhub-dialog-foot' },
            h('a', {
              className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-primary dsh-skillhub-star-go',
              href: GITHUB_URL,
              target: '_blank',
              rel: 'noreferrer noopener',
              title: T('starCtaTitle'),
              onClick: onClose,
            }, ICON_GITHUB_STAR, h('span', null, T('starGo'))),
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', onClick: onClose }, T('starLater')))))
    }

    function AccountMenu({ user, onOpenSite, onOpenPay, onOpenStar, onNotice, onRefresh }) {
      const name = T('loggedIn', { name: user?.displayName || user?.username || '' })
      const [open, setOpen] = useState(false)
      const [checkingIn, setCheckingIn] = useState(false)
      const checkingRef = useRef(false)
      const checkInTimer = useRef(null)
      const rootRef = useRef(null)
      const triggerRef = useRef(null)
      const alreadyCheckedIn = checkedInToday(user?.lastCheckInDate)
      useEffect(() => () => { if (checkInTimer.current) clearTimeout(checkInTimer.current) }, [])
      // 照官网:先签到(成功提示 + 刷新积分/签到状态),1 秒后弹「高级会员」;已签到或失败也照样弹,用户点签到就是要看会员弹窗
      const handleCheckIn = async () => {
        if (checkingRef.current) return
        const openMember = () => { checkInTimer.current = null; onOpenPay('member') }
        const queueMember = () => {
          if (checkInTimer.current) clearTimeout(checkInTimer.current)
          checkInTimer.current = setTimeout(openMember, 1000)
        }
        if (alreadyCheckedIn) {
          onNotice({ kind: 'info', text: T('checkInAlready') })
          queueMember()
          return
        }
        checkingRef.current = true
        setCheckingIn(true)
        try {
          const data = await api('check-in')
          onNotice(data.alreadyCheckedIn
            ? { kind: 'info', text: T('checkInAlready') }
            : { kind: 'success', text: T('checkInSuccess', { points: data.bonusPoints ?? 10 }) })
          onRefresh?.()
        } catch (error) {
          onNotice({ kind: 'error', text: error?.code === 'NETWORK' ? T('errorNetwork') : (error?.message || T('checkInFailed')) })
        } finally {
          checkingRef.current = false
          setCheckingIn(false)
          queueMember()
        }
      }
      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => { if (!rootRef.current?.contains(event.target)) setOpen(false) }
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          setOpen(false)
          triggerRef.current?.focus()
        }
        const onBlur = () => setOpen(false)
        document.addEventListener('pointerdown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        window.addEventListener('blur', onBlur)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
          window.removeEventListener('blur', onBlur)
        }
      }, [open])
      const points = Number.isFinite(user?.skillPoints) ? Math.trunc(user.skillPoints) : null
      return h('div', { className: 'dsh-skillhub-account', ref: rootRef },
        h('button', {
          type: 'button',
          className: 'dsh-skillhub-star-btn',
          title: T('starCtaTitle'),
          onClick: onOpenStar,
        }, ICON_GITHUB, h('span', null, T('star'))),
        h('button', {
          type: 'button',
          className: 'dsh-skillhub-signin-btn',
          title: alreadyCheckedIn ? T('checkInDoneTitle') : T('checkIn'),
          disabled: checkingIn,
          'aria-busy': checkingIn ? 'true' : 'false',
          onClick: handleCheckIn,
        }, checkingIn ? SPINNER : ICON_CALENDAR, h('span', null, T('checkIn'))),
        h('div', { className: 'dsh-skillhub-wallet', role: 'group', 'aria-label': T('walletLabel') },
          h('button', { type: 'button', className: 'dsh-skillhub-wallet-btn dsh-skillhub-wallet-btn--member', title: T('memberTitle'), onClick: () => onOpenPay('member') }, ICON_CROWN, h('span', null, T('member'))),
          h('button', {
            type: 'button',
            className: `dsh-skillhub-wallet-btn dsh-skillhub-wallet-btn--points${points !== null ? ' dsh-skillhub-wallet-btn--live' : ''}`,
            title: T('pointsTitle'),
            'aria-disabled': points !== null ? 'false' : 'true',
            onClick: () => onOpenPay('points'),
          }, ICON_POINTS, h('span', null, points !== null ? count(points) : T('points')))),
        h('button', { type: 'button', className: 'dsh-skillhub-account-trigger', ref: triggerRef, title: name, 'aria-haspopup': 'menu', 'aria-expanded': open, onClick: () => setOpen(!open) },
          user?.avatarUrl ? h('img', { className: 'dsh-skillhub-avatar', src: user.avatarUrl, alt: '' }) : null,
          h('span', { className: 'dsh-skillhub-account-name' }, name),
          ICON_CHEVRON),
        open
          ? h('div', { className: 'dsh-skillhub-menu', role: 'menu' },
            h('button', { type: 'button', className: 'dsh-skillhub-menu-item', role: 'menuitem', onClick: () => { setOpen(false); onOpenSite() } }, T('enterSite')))
          : null)
    }

    /**
     * 账户区(会员 / 积分 / 头像昵称):面板页头右端的一行(margin-left:auto 靠右),不再做任何几何测量。
     * 旧版钉在宿主插件页 tab 行最右侧的 fixed + 量几何方案随 tab 入口一起退役。
     */
    /**
     * 统一登录弹窗:SkillPie 走官网配对登录;SkillHub 由宿主代走手机号验证码,
     * 或让用户粘贴官网登录后创建的 Personal API Token。
     */
    function LoginDialog({ me, hubUser, initialTab, onClose, onSkillPieLogin, onHubAccount }) {
      const [tab, setTab] = useState(initialTab || (me ? 'skillhub' : 'skillpie'))
      const [phone, setPhone] = useState('')
      const [code, setCode] = useState('')
      const [challenge, setChallenge] = useState('')
      const [cooldown, setCooldown] = useState(0)
      const [sending, setSending] = useState(false)
      const [verifying, setVerifying] = useState(false)
      const [tokenOpen, setTokenOpen] = useState(false)
      const [token, setToken] = useState('')
      const [tokenBusy, setTokenBusy] = useState(false)
      const [logoutBusy, setLogoutBusy] = useState(false)
      const [error, setError] = useState('')
      const dialogRef = useRef(null)

      useEffect(() => {
        dialogRef.current?.focus()
        const onKeyDown = (event) => { if (event.key === 'Escape' && !verifying && !tokenBusy && !logoutBusy) onClose() }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [onClose, verifying, tokenBusy, logoutBusy])

      useEffect(() => {
        if (cooldown <= 0) return undefined
        const timer = setTimeout(() => setCooldown((value) => Math.max(0, value - 1)), 1000)
        return () => clearTimeout(timer)
      }, [cooldown])

      const errorText = (failure) => {
        if (failure?.code === 'NETWORK') return T('errorNetwork')
        if (failure?.code === 'HUB_SMS_INVALID') return T('loginSmsInvalid')
        if (failure?.code === 'HUB_SMS_EXPIRED') return T('loginSmsExpired')
        if (failure?.code === 'RATE_LIMITED') return T('loginRateLimited')
        if (failure?.code === 'UNAUTHORIZED') return T('loginTokenInvalid')
        if (failure?.code === 'HUB_SESSION_MISSING') return T('loginSessionMissing')
        return failure?.message || T('errorGeneric', { error: String(failure) })
      }

      const switchTab = (next) => {
        if (tab === next) return
        setTab(next)
        setError('')
      }

      const sendCode = async () => {
        if (sending || cooldown > 0) return
        const value = phone.trim()
        if (!/^1[3-9]\d{9}$/.test(value)) { setError(T('loginNeedPhone')); return }
        setSending(true)
        setError('')
        try {
          const data = await api('skillhub-sms-send', { phone: value })
          setChallenge(data.challenge || '')
          setCooldown(Number.isFinite(data.resendAfter) ? data.resendAfter : 60)
          setCode('')
        } catch (failure) {
          setError(errorText(failure))
        } finally {
          setSending(false)
        }
      }

      const verify = async (event) => {
        event?.preventDefault?.()
        if (verifying) return
        if (!challenge) { setError(T('loginNeedCode')); return }
        const value = code.trim()
        if (!/^\d{4,8}$/.test(value)) { setError(T('loginNeedCode')); return }
        setVerifying(true)
        setError('')
        try {
          const data = await api('skillhub-sms-verify', { challenge, code: value })
          onHubAccount(data.user ? { user: data.user, loggedInAt: data.loggedInAt ?? null } : null)
          setCode('')
          setChallenge('')
          setCooldown(0)
        } catch (failure) {
          setError(errorText(failure))
        } finally {
          setVerifying(false)
        }
      }

      const tokenLogin = async (event) => {
        event?.preventDefault?.()
        if (tokenBusy) return
        const value = token.trim()
        if (!value) { setError(T('loginNeedToken')); return }
        setTokenBusy(true)
        setError('')
        try {
          const data = await api('skillhub-token-login', { token: value })
          onHubAccount(data.user ? { user: data.user, loggedInAt: data.loggedInAt ?? null } : null)
          setToken('')
        } catch (failure) {
          setError(errorText(failure))
        } finally {
          setTokenBusy(false)
        }
      }

      const logoutHub = async () => {
        if (logoutBusy) return
        setLogoutBusy(true)
        setError('')
        try {
          await api('skillhub-logout')
          onHubAccount(null)
          setTokenOpen(false)
        } catch (failure) {
          setError(errorText(failure))
        } finally {
          setLogoutBusy(false)
        }
      }

      const pieName = me ? (me.displayName || me.username || me.handle || T('sourceSkillpie')) : ''
      const hubName = hubUser ? (hubUser.displayName || hubUser.username || hubUser.handle || T('sourceSkillhub')) : ''
      const busy = sending || verifying || tokenBusy || logoutBusy

      const skillpiePanel = h('div', { className: 'dsh-skillhub-login-panel', role: 'tabpanel' },
        h('p', { className: 'dsh-skillhub-login-lead' }, T('loginPieLead')),
        me ? h('div', { className: 'dsh-skillhub-login-signed' }, T('loginPieCurrent', { name: pieName })) : null,
        h('div', { className: 'dsh-skillhub-login-actions' },
          h('button', {
            type: 'button',
            className: 'dsh-skillhub-button dsh-skillhub-button-primary',
            disabled: Boolean(me),
            onClick: onSkillPieLogin,
          }, me ? T('loggedIn', { name: pieName }) : T('loginPieAction'))))

      const hubPanel = h('div', { className: 'dsh-skillhub-login-panel', role: 'tabpanel' },
        h('p', { className: 'dsh-skillhub-login-lead' }, T('loginHubLead')),
        hubUser
          ? [
            h('div', { key: 'signed', className: 'dsh-skillhub-login-signed' },
              hubUser.avatarUrl ? h('img', { className: 'dsh-skillhub-avatar', src: hubUser.avatarUrl, alt: '' }) : null,
              h('span', null, T('loginHubCurrent', { name: hubName }))),
            h('div', { key: 'actions', className: 'dsh-skillhub-login-actions' },
              h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', disabled: logoutBusy, onClick: logoutHub },
                logoutBusy ? SPINNER : null, T('loginHubLogout'))),
          ]
          : [
            tokenOpen
              ? h('form', { key: 'token', className: 'dsh-skillhub-login-panel', onSubmit: tokenLogin },
                h('p', { className: 'dsh-skillhub-field-hint' }, T('loginTokenHint')),
                h('div', { className: 'dsh-skillhub-login-row' },
                  h('input', {
                    className: 'dsh-skillhub-input',
                    type: 'password',
                    autoComplete: 'off',
                    value: token,
                    placeholder: T('loginTokenPlaceholder'),
                    'aria-label': T('loginTokenPlaceholder'),
                    onChange: (event) => setToken(event.target.value),
                  }),
                  h('button', { type: 'submit', className: 'dsh-skillhub-button dsh-skillhub-button-primary', disabled: tokenBusy },
                    tokenBusy ? SPINNER : null, T(tokenBusy ? 'loginTokenSubmitting' : 'loginTokenSubmit'))),
                h('div', { className: 'dsh-skillhub-login-actions' },
                  h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', disabled: tokenBusy, onClick: () => { setTokenOpen(false); setError('') } }, T('loginTokenToggleHide'))))
              : h('form', { key: 'sms', className: 'dsh-skillhub-login-panel', onSubmit: verify },
                h('div', { className: 'dsh-skillhub-field' },
                  h('label', { className: 'dsh-skillhub-field-label' }, T('loginPhone')),
                  h('input', {
                    className: 'dsh-skillhub-input',
                    type: 'tel',
                    inputMode: 'numeric',
                    autoComplete: 'tel',
                    maxLength: 11,
                    value: phone,
                    placeholder: T('loginPhonePlaceholder'),
                    onChange: (event) => setPhone(event.target.value.replace(/\D/g, '').slice(0, 11)),
                  })),
                h('div', { className: 'dsh-skillhub-field' },
                  h('label', { className: 'dsh-skillhub-field-label' }, T('loginCode')),
                  h('div', { className: 'dsh-skillhub-login-row' },
                    h('input', {
                      className: 'dsh-skillhub-input',
                      type: 'text',
                      inputMode: 'numeric',
                      autoComplete: 'one-time-code',
                      maxLength: 8,
                      value: code,
                      placeholder: T('loginCodePlaceholder'),
                      onChange: (event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 8)),
                    }),
                    h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', disabled: sending || cooldown > 0, onClick: sendCode },
                      sending ? SPINNER : null,
                      T(sending ? 'loginSendingCode' : cooldown > 0 ? 'loginResendIn' : 'loginSendCode', { seconds: String(cooldown) })))),
                h('div', { className: 'dsh-skillhub-login-actions' },
                  h('button', { type: 'submit', className: 'dsh-skillhub-button dsh-skillhub-button-primary', disabled: verifying },
                    verifying ? SPINNER : null, T(verifying ? 'loginSubmitting' : 'loginSubmit')))),
            h('button', { key: 'toggle', type: 'button', className: 'dsh-skillhub-login-token-toggle', disabled: busy, onClick: () => { setTokenOpen(!tokenOpen); setError('') } },
              T(tokenOpen ? 'loginTokenToggleHide' : 'loginTokenToggleShow')),
          ],
        error ? h('div', { className: 'dsh-skillhub-error', role: 'alert' }, error) : null)

      return h('div', { className: 'dsh-skillhub-overlay', onMouseDown: (event) => { if (event.target === event.currentTarget && !busy) onClose() } },
        h('div', {
          className: 'dsh-skillhub-dialog dsh-skillhub-login',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'dsh-skillhub-login-title',
          ref: dialogRef,
          tabIndex: -1,
        },
          h('div', { className: 'dsh-skillhub-dialog-head' },
            h('h2', { id: 'dsh-skillhub-login-title', className: 'dsh-skillhub-dialog-title' }, T('login')),
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-icon', 'aria-label': T('dismiss'), title: T('dismiss'), disabled: busy, onClick: onClose }, '×')),
          h('div', { className: 'dsh-skillhub-dialog-body' },
            h('div', { className: 'dsh-skillhub-login-tabs', role: 'tablist' },
              h('button', { type: 'button', role: 'tab', className: 'dsh-skillhub-login-tab', 'aria-selected': tab === 'skillpie' ? 'true' : 'false', onClick: () => switchTab('skillpie') }, T('loginTabSkillpie')),
              h('button', { type: 'button', role: 'tab', className: 'dsh-skillhub-login-tab', 'aria-selected': tab === 'skillhub' ? 'true' : 'false', onClick: () => switchTab('skillhub') }, T('loginTabSkillhub'))),
            tab === 'skillpie' ? skillpiePanel : hubPanel)))
    }

    /** SkillHub 登录态胶囊:显示在页头账户区;点击打开统一登录弹窗(可退出)。 */
    function HubAccountChip({ user, onClick }) {
      const name = user?.displayName || user?.username || user?.handle || T('sourceSkillhub')
      return h('button', { type: 'button', className: 'dsh-skillhub-account-trigger dsh-skillhub-hub-chip', title: T('hubAccountTitle'), onClick },
        user?.avatarUrl ? h('img', { className: 'dsh-skillhub-avatar', src: user.avatarUrl, alt: '' }) : null,
        h('span', { className: 'dsh-skillhub-account-name' }, name),
        h('span', { className: 'dsh-skillhub-hub-chip-tag' }, T('sourceSkillhub')))
    }

    function AccountBar({ children }) {
      return h('div', { className: 'dsh-skillhub-account-bar' }, children)
    }

    /** 插件页头与侧栏入口统一使用用户提供的图片，以 data URI 随客户端模块加载。 */
    const SKILLMAKET_LOGO_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDIBCQkJDAsMGA0NGDIhHCEyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMv/AABEIAHgAeAMBEQACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/APUvDnhzQ5PC+kyy6Lp0kj2ULMzWqEsSgJJJHJoA8B+N13YR+L/7L0+wtbaO3iUuYYlQkkZwQAOmaAPLiflHJzzmgPIbk+p/OgBcnHU/nQAmT6n86PIBTkEdc0wHEYYDJ4680CBOWP0px0EGTknsOPSh6gIxxjk9KQLyGgn0osM7X4Y6jbWHjnTlu7W3ura4byJY54w64boQCCAQcc+9IZ9Zjwx4fI/5AWmf+Akf+FAGT4j8N6FF4Y1aWLRdOjdLKZlZbVAVIQkEEDigDT8NkL4P0dj2sISf+/YoA+O/G2qvrXjHVL1yTunZRn0BwP5UAc7QAo5oAXBOAKoAAycepoAcqneM96dhEnl8qSc5yfwouSMHD8ZGKT0GO6RBccsaEAki/OQOgFNoIkeAAKzGWtNma11K1nXO6OVXGPYg0xn3XaP51nBJnO6NW+uQDQBQ8U/8ilrX/XhP/wCi2oAq6RL5HgHTpcFtmmRHA/65CgD4rvnEl/cuDkNKxz+JoArAEnAoAXbRYCRBlj6AGmkK4+CMklscKMmqsTYdDGXkJAzgYz/WnEmTuWhB8sjkfKi4Huf85q7EKZXht3kXIGS5449KzUS51NSSG2Z7sJjhM5/CtFEmc9CNojh2I/i2j61DiCRC0WF4zncRUOJomJbqXuo1AyS4wB9aCmfdunR+VplrH/dhQfkoFIEVPFP/ACKWtf8AXhP/AOi2oGReH4hceCdLhPIfTolP4xgUAfFms2b6frd9ZuMNBcSRkemGIoAqIMEH14pIkAvT3OBWqQE2OD1wx/SnYi5MxCWioCNzEsx/kKaRNyxbBLe3GeXcbiB2Hemo2IqMjurkLEIEIx1YjuaG7DpxuPhnMcIk6YXCD2pkyjqLATDDJcuSHf5VAPryaLlSjoVfM3qns+T9T1qWy0iOYgLnvk/nUNlpE+iWz3ut2Nugy0s6IM+pIAqSmfc8EYigSP8AuKF/KkCM7xT/AMilrX/XhP8A+i2oGHhb/kUtF/68IP8A0WtDA+WvjNoz6T8R9QfyyIrvbOrdiWHOPxBpRdhHAZAAI/Gq5QHBsYPcDimtCeUUuWbP4AUkxWJQy53v0HQev1qrhYe1wAhbqSeuKqUyFTsL9hnVFnnRo4m+YFhgsPUCpRotBSZGcLsxkBgCOg7E0c5HISR215qd7DY2kLySudqIByxPU47VPOaRiX/E3hbU/CN7DaanEFMsayo6nKt6gH1B4P0oUhyRiqklxcJDEpeSRwqqOpJOAB9eKGwjofU2j+A7Hw/onhuxitYXvYr+KaWZlG4sFZnOfTAIA9AKyjKxdj06tCTJ8U/8ilrX/XhP/wCi2oATwt/yKWjf9eMH/otaCUcH8YvCMPiG00qZpPJP2kWzy4GFDghCT6b9o/4FWcnYtI+Z9Y0i90PUptPv4TFPEcEEcH0IPcH1q4TsK1jPPI69qqQrk0kE0DhZInRioYAggkEZB/E1AWGiPaP3u5c9MqeR61Vwsd/4R0zwXHEb/VtZjmmhXetmY2UueygkYJzWbZrY6LR/A99421q41nVbWa00eMExxqMFwBwqg9RgcnpUqdg5DMsD4YstUmurbSr3X9RDHyrOzhYQQ9l3MQSxHGcDGc1QmjT0Oy+IK3E11ong63sbqdzI95dxDeMngKZCAoHoDSBHRan4E8Y+KvB19b+LZbVtRtG+0afcxupY8HfEwUAYIAwex9qUWNo5L4M+Dra+1W48R60yRWGkMCDKwCmUZOWJOAFxn64rS5m9D3/R5hrtxHrMYYWCoVsiRgyhsbpcdgQAFzzjJ7ipjCwXOizWgrmT4p/5FLWv+vCf/wBFtQMPC3/IpaL/ANeEH/otaAJ9Y0yDV9JubC4BEc6Fdy9VPUMPcEAj3AoA8l8Z+G7HV9Mey8StFp2qRDEGpSKVt5SOjB+gDdShIIJOMjBPLGLizo57o8R8PaHDd+Ll0S7u4hHI5j8+Jg6sRyMHoQcY/Gt5OyMYK7PpvRtLtIoEQwoQihQCoOABgDkdq85zO5QsYnxJTW9N0KO/8N28k1wJVSSBLdJVVMElghQkknAJzxXRSZz1GW/Dnhi017w9puo+KfD1kmr+WS8ZgCAfMSpKgAAkYJHarlImMDuEUIoVVCqoAAAwAOwAFZpF2PNfibB43hewtfBdvJFZy7jcNZKqsZCeNx4IGOc+ucmtqWxlI9F0u1ltdLtoLhi8yRKJWLl8vgFsEkkjOcZqd2EdButTpZaDqFxK21I7eRiSegCmiKGz5A0Kzu/EPiKy0SKeVYb67AaHeQgy2SSM4yBn8q6omTPtO1t4rK0htYFCxQosaAdgBgD9aQFigDI8U/8AIpa1/wBeE/8A6LagA8Lf8ilov/XhB/6LWgDXoA5/xloo8ReENT0rjdPAQmRn5hyP1AqWtQWx8cxWGo6Z4ijshDJHqEcyiNCNrbwQV6+vH50TWgQlqfVHhi9e80q2nmjaOaRAZEYYKtjkEfXNeZKNj0IyudEZHjUGOMuxPABAH4k9K0g7Gc0SRtK4JkjVM9AGyfxOMVoyUTKM0JA2RyQTyNxctGAwICKOR3BJzya0hsYlsLgAZJ96qCuwMHxjYRaj4VvrWaaWON1AIiA3SEkAIM8ZYkD8apITPIfhF8PNSi8Vvrep25tTp1xIhglQgsxBGVPsSOehrVGTPoegoKAMjxT/AMilrX/XhP8A+i2oAPC3/IpaL/14Qf8AotaANegAoA898VfCjSPFPidNdnurq3uljCYhxgsv3Xye44474oAbpc0sM81tdKEvLZglwmMAkjh19VYZIP1B5Brz5xOynI6a3lDqCOtZxdjSSuWkGRmtkZNkgHpVohskWqTEx4PbFWmQ0ZCH+2dTjdVzp1k+4P2nmGQMeqpzz3bGPu82Qb9UhC0wCgDI8U/8ilrX/XhP/wCi2oAPC3/IpaL/ANeEH/otaANegAoAKAMLWdCTU/LuIZRbX8QIin27gAeSrDI3KccjPuMHmspQuOMrGL9rm0wlNTt5LMjrIAZISB3EgHA9mANc7pnRGoa1lqENygaKaKRT0aNww/MGkinE0VfI6VaIaKd9remaZtF7fQQu5CpGXBdiegCjk/lWigRcYYLzV1xMr21g3WNXHmzD3IOFU+gJJzyQMg2omdzYhhjgiSKJFSNAFVVGAoHQAdhV2ETUyRaCgoAyPFP/ACKWtf8AXhP/AOi2oAPC3/IpaL/14Qf+i1oA16ACgAoAglmjgheaV1SNFLMzHAUAZJJ+lAHkXiL403lvqj6X4e8MXl3cAEiS5R1DKB95UAyR7kigCHwtqGmeO9Q/te9s7Z7qRPss0Bh2G1lXLBcZywYZIYnOUI46VzVYmtJnfW3hfR0POnx4PUbmK/kTj9Kzg7mk1c8u8Ta1pvgL4229zKiRaTc6eq3MUcIbH3sEL9QDkeprqic8jpL3x/YaJZaH4p0u2mbRNXka3ubUAKyuCdsiqDgNwQQOoI7im0JHpljewahZx3VtJvhkGVYfkQR1BByCDyCMVQF2gAoAKAMjxT/yKWtf9eE//opqADwt/wAilov/AF4Qf+i1oA16ACgAoA83+KHjbTvD+jwRyl7hZbpUmih4LKuWZdxGOoUEZyATxQBT8OeM7fxn4V1W58NQiLxBaRFkt7kBiGxkEY6gkYHvjIoA8j0u2+JI1G78VWWjXO+4YGfbbBFlIOc+WMEkEZyBnP1NTKNwi7HqGm/HPww1kP7XjvbDUI1xNB5BYbwOdpB6ZzjOOlQqZfOc9oPhSX4t+L7zxdr1rcW2hnbHZwbtrSqvABPXbjJJHUkgGtIks6/X/CGlLqvhbQbG0itNLsrqXVZ1LkBEQA4GTk5YjI7CmxMyfB3xBmOpeKNfuljj8JfbQElJCtG5AG4L/ECACQOcnIB5oA9ftLu3v7OK7tJkmt5lDxyIcqynoQaALNABQBkeKf8AkUta/wCvCf8A9FtQAeFv+RS0X/rwg/8ARa0Aa9ABQAxztjZvQE0AeNePtT0TSI/DE+t2hntfskjxxiMODKwQkkE4ycnk9zQByur+IPC8qp4p8HX66dq9rFi6svL8n7RFkBhgDG4DPI9B9aAL9v8AtDxQ2w36BK8+47h9oAUDnGDjOemePWkIzrv4zWs+ozX8Hgq1kSZUUvcYY+YM4O7bjkEDHtmgC5/wk3xW8QWdtpei+H30i2ZMLLHCUOBzku3Cg+wGe1WCLOi+AtZl0nUodd8T/Y9U1dZYXeZhJxG64UOSDgknIHUAY6GpGjl7+Z01228MXFjCvh/QRidA8j28k2AWlleJSSCT0wMDg45oURWPZ/h3dXpuNW02axtLayg8ia0NjIXt3WRSd0ZIBCnaDjsSfWkwsegUxhQBkeKf+RS1r/rwn/8ARbUAHhb/AJFLRf8Arwg/9FrQBr0AV7mcW1pLPtL+WhbaOpwM4FAGYtg90pbVLl5S4+aCImOJQf4cA5b3yTn0A4oA87+INv4X0DWNN1DVdPh+xxW0nlr5e7MgZQAFJwTg9+BQBw8unaX44sbnX7Xwha6PolgRJNdmcxyXABBYKoAUnGfxIGc0AWNL8b+FPCjRxzeEbmO3lG6OeazVSy84I3DJB9Qe9IQnijx5D4vtLKPQ/D2srBB5ilYYVCOGAA5UEAgj9TQBq2ms/FS90G2tdP01ND0+ztwr3l0A0hVRycNk9BwAvpzTBnoUyz6VbWdhaNNPqLaZJHHIULZlYrl2zwBuJJyfUVI0efXVt49+HNzpZOqWesaVd3K2X2IRiJWaT1GOCTn5uffrUxncLHoek+G08EeGljsbh1dHEkyDBjkZmAIAIyAAQBjGABWm4WO3oAKAMjxT/wAilrX/AF4T/wDotqAMrw54k0KLwxpMUutadG6WUKsrXSAqQgBBBPFAGr/wlHh//oO6Zj/r7j/xoAz9a8T6IdJnWHW9NLttXAuoycFgDxn0JoAnbxL4fLNjW9NPPa7j/wAaAPPfilJ4b8RafZJLqlhL9jaS5VVuVIkKhR5ZIOQGyRkc8A9qSA4698Tw6/LpPhmOCCDw9a3CyXv2eZTE4XkIpOCyg9eOTzVIk6TxL4itdf8AF/h5Lkwx+GtPfz5/3kThpACFBQMSVGAOh6nihIZHYeIbG++L19Hpmv2+j6HZWoCrDNGkN1IQMkK3ykgseQM/LUyYy78QL+eaDTv7J8Y20ti9zGt/bNcxbnQsMkMMHbjOV6c5qYjaOg1vW9Kl8UWV7b6rp0ptIWYL9sjUMCwBUNnAOOcHg4psaLEWseHfEF/a3d/dafHFp0he2W4vIi3mjjeAGOAADgk85zipihNmrrfiTQpNHnRNa01iSowLqMk/MM960EjT/wCEn8P/APQd0z/wLj/xoAP+En8P/wDQd0z/AMC4/wDGgDJ8R+JNCl8MatFFrWnSO9lMqqt0hLEoQAADzQB//9k='

    function SkillmaketLogo({ size = 22 }) {
      return h('img', {
        className: 'dsh-skillhub-logo-image',
        src: SKILLMAKET_LOGO_DATA_URL,
        width: size,
        height: size,
        alt: '',
        'aria-hidden': 'true',
        draggable: false,
        style: { display: 'block', width: size, height: size, flex: 'none', objectFit: 'cover', borderRadius: Math.max(4, Math.round(size * 0.18)) },
      })
    }

    /** 侧栏入口也使用同一图片，不再使用旧的内联 SVG。 */
    function SkillmaketGlyph({ size = 18 }) {
      return h(SkillmaketLogo, { size })
    }

    function SkillmaketSection() {
      // 账户与目录
      const [me, setMe] = useState(null) // null = 未登录;{ user, expiresAt, loggedInAt }
      const [hubMe, setHubMe] = useState(null) // SkillHub 登录态(与 SkillPie 账号互不影响)
      const [loginOpen, setLoginOpen] = useState(false)
      const [loginInitialTab, setLoginInitialTab] = useState('skillpie')
      const [purchases, setPurchases] = useState(null) // null = 未知;Set<normalizedName>
      const [categories, setCategories] = useState([])
      const [sources, setSources] = useState(['skillpie', 'skillhub']) // 技能来源:SkillPie / Skillhub
      const [installedList, setInstalledList] = useState([])
      const [installedNames, setInstalledNames] = useState([])
      // 首次「已安装」落地之前不取列表:否则第一页是带着已安装的取回来的,剔掉后缺一截、也凑不满
      const [installedReady, setInstalledReady] = useState(false)
      // 视图:market / installed;技能详情与 SKILL.md 改为弹窗(不切页)
      const [view, setView] = useState({ mode: 'market' })
      const [skillTarget, setSkillTarget] = useState(null) // 技能详情弹窗 { name }
      const [fileTarget, setFileTarget] = useState(null) // SKILL.md 弹窗 { name }
      // 筛选与列表
      const [query, setQuery] = useState('')
      const [debounced, setDebounced] = useState('')
      const [categoryId, setCategoryId] = useState('')
      const [sort, setSort] = useState('comprehensive')
      const [filter, setFilter] = useState('all')
      const [mine, setMine] = useState(false) // 「我的发布」开关:开着时列表只看自己发布的技能,再点一次恢复
      const [reloadKey, setReloadKey] = useState(0)
      const [listing, setListing] = useState({ status: 'idle', skills: [], nextCursor: null, totalCount: 0, error: '' })
      const [busy, setBusy] = useState([])
      // 进行中的流程:配对登录 / 等付款(sessionStorage 里恢复,插件页切 tab 会卸载)
      const [flow, setFlow] = useState(readFlow)
      const [flowState, setFlowState] = useState(readFlow ? 'waiting' : 'idle') // idle | starting | waiting | expired | error
      const [flowError, setFlowError] = useState('')
      const [notice, setNotice] = useState(null) // { kind: info|warn|error|success, text, link? }
      const [detail, setDetail] = useState(null)
      const [file, setFile] = useState(null)
      const [detailTick, setDetailTick] = useState(0)
      // 「最近收录」横向栏:sort=latest 的独立一串,滚到末尾续取
      const [latest, setLatest] = useState({ status: 'idle', items: [], error: '' })
      // 本次挂载里发起的流程 key:它们的首轮轮询稍等再查;其余都是恢复的,立刻查
      const freshFlows = useRef(new Set())
      const [publishOpen, setPublishOpen] = useState(false)
      // 充值 / 会员弹窗:null | 'points' | 'member'。关掉弹窗不取消订单,进行中的付款留在 flow 里,条幅上可「继续付款」
      const [payOpen, setPayOpen] = useState(null)
      const [unlockTarget, setUnlockTarget] = useState(null) // 待确认解锁的付费技能(登录后才弹)
      const [payTier, setPayTier] = useState(null) // 解锁弹窗「去开通」预选的会员档
      const [payReason, setPayReason] = useState(null) // 触发付款弹窗的原因(如 download_limit)
      // 「发布技能」:先在按钮上检查本地技能(能不能打包、技能派上有没有),检查完再弹窗;checks 是弹窗要用的逐技能结果
      const [publishPrep, setPublishPrep] = useState({ status: 'idle', checks: {} }) // idle | checking
      const prepSeq = useRef(0)
      // 挂载那次账户请求:落地前 me 为 null 只说明「还不知道」,「发布技能」要先等它,否则已登录的用户会被白白送去配对登录
      const meLoadedRef = useRef(false)
      const meTaskRef = useRef(null) // resolve 成账户值(null = 未登录)
      // 登录流程的轮询回调拿着旧闭包,检查时要从 ref 读最新的本地技能列表
      const installedRef = useRef(installedList)
      installedRef.current = installedList
      useEffect(() => () => { prepSeq.current += 1 }, [])
      const mineOn = mine && Boolean(me?.user?.id) // 「我的发布」生效中:按作者过滤要用账户 id
      const sourcesKey = sources.join(',')
      const listKey = `${debounced}\u0000${categoryId}\u0000${sort}\u0000${filter}\u0000${sourcesKey}\u0000${mineOn ? String(me.user.id) : ''}`
      // 列表请求参数:「我的发布」按作者过滤(这时不剔已安装——自己的技能多半本地也装着,剔了列表就是空的);
      // 平时把已安装的剔掉(宿主取回后剔,凑不满一页会接着翻页),列表里只剩还没装的
      const excludeInstalled = () => installedRef.current.map((skill) => skill.normalizedName)
      // 三个复选框:「全部」等价于两个来源都选中;取消任一来源时「全部」自动取消。
      const applySources = (next) => {
        const ordered = ['skillpie', 'skillhub'].filter((source) => next.includes(source))
        setSources(ordered)
        setCategoryId('')
        if (!ordered.includes('skillpie')) setMine(false)
      }
      const toggleAllSources = () => applySources(sources.length === 2 ? [] : ['skillpie', 'skillhub'])
      const toggleSource = (source) => applySources(sources.includes(source) ? sources.filter((item) => item !== source) : [...sources, source])
      const listParams = (cursor) => ({
        sources,
        query: debounced,
        categoryId: categoryId || undefined,
        sort,
        filter: filter === 'all' ? undefined : filter,
        ...(mineOn ? { ownerUserId: String(me.user.id) } : { exclude: excludeInstalled() }),
        ...(cursor ? { cursor } : {}),
        limit: PAGE_SIZE,
      })
      // 「全部」列表上一轮的结果 { key, listing }:从「我的发布」切回来时直接拿它顶上,不用再等站点
      const listingCache = useRef(null)
      // 首屏缓存:挂载时从 sessionStorage 读一次(坏数据丢弃,跨天保留兜底);命中时列表立刻 ready
      const marketCache = useRef((() => {
        try {
          const raw = sessionStorage.getItem(STORAGE_MARKET)
          if (!raw) return null
          const parsed = JSON.parse(raw)
          if (!parsed || parsed.v !== 4 || !Array.isArray(parsed.skills)) return null
          return {
            listing: { status: 'ready', skills: parsed.skills, nextCursor: parsed.nextCursor ?? null, totalCount: parsed.totalCount ?? 0, error: '' },
            installed: Array.isArray(parsed.installed) ? parsed.installed : [],
            day: typeof parsed.day === 'string' ? parsed.day : '',
          }
        } catch { return null }
      })())
      const flowKey = flow ? (flow.type === 'pair' ? `pair:${flow.code}` : `pay:${flow.orderNo}`) : ''
      const detailName = skillTarget?.name || ''
      const detailMarket = skillTarget?.market || 'skillpie'
      const detailSlug = skillTarget?.slug || ''
      const detailNamespace = skillTarget?.namespace || ''
      const fileName = fileTarget?.name || ''

      const readMeCache = () => {
        try {
          const parsed = JSON.parse(sessionStorage.getItem(STORAGE_ME) || 'null')
          if (!parsed || typeof parsed !== 'object' || !parsed.user || !Number.isFinite(parsed.at) || Date.now() - parsed.at > ME_CACHE_TTL) return null
          return { user: parsed.user, expiresAt: parsed.expiresAt ?? null, loggedInAt: parsed.loggedInAt ?? null }
        } catch { return null }
      }
      const writeMeCache = (account) => {
        try {
          if (account && account.user) sessionStorage.setItem(STORAGE_ME, JSON.stringify({ at: Date.now(), user: account.user, expiresAt: account.expiresAt ?? null, loggedInAt: account.loggedInAt ?? null }))
          else sessionStorage.removeItem(STORAGE_ME)
        } catch { /* 存不下就算了 */ }
      }
      const reloadMe = () => api('me')
        .then((data) => { const account = data.user ? data : null; writeMeCache(account); setMe(account) })
        .catch(() => {})
      const reloadHubMe = () => api('skillhub-me')
        .then((data) => { setHubMe(data.user ? { user: data.user, loggedInAt: data.loggedInAt ?? null } : null) })
        .catch(() => {})
      const openLogin = (tab = 'skillpie') => {
        setLoginInitialTab(tab)
        setLoginOpen(true)
      }
      const loadInstalled = () => api('installed')
        .then((data) => {
          const skills = Array.isArray(data.skills) ? data.skills : []
          setInstalledList(skills)
          setInstalledNames(skills.map((skill) => skill.normalizedName))
        })
        .catch(() => {})
        .finally(() => setInstalledReady(true))
      const onInstalled = (result, title) => {
        const name = result?.normalizedName
        setNotice({
          kind: 'success',
          text: T(result?.status === 'updated' ? 'noticeUpdated' : 'noticeInstalled', { title, path: result?.path ?? '' }),
        })
        maybeAutoOpenStarGuide(result, installedNames.length)
        loadInstalled()
        setMe((prev) => (prev ? { ...prev } : prev)) // 重取购买列表
        if (detail && detail.name === name) setDetailTick((n) => n + 1)
      }

      const dismissFlow = () => { writeFlow(null); setFlow(null); setFlowState('idle'); setFlowError('') }

      const startPair = async (next = null) => {
        setFlowError('')
        setFlowState('starting')
        setFlow({ type: 'pair', code: '', loginUrl: '', startedAt: Date.now(), next, opened: true })
        try {
          const data = await api('pair-start')
          const entry = { type: 'pair', code: data.code, loginUrl: data.loginUrl, startedAt: Date.now(), next, opened: data.opened !== false }
          freshFlows.current.add(`pair:${data.code}`)
          writeFlow(entry)
          setFlow(entry)
          setFlowState('waiting')
        } catch (error) {
          setFlowError(error.code === 'NETWORK' ? T('errorNetwork') : error.message)
          setFlowState('error')
        }
      }

      // 充值 / 开通会员入口:没登录先走配对登录(登录后 next.type === 'pay' 自动打开弹窗);账户还没回来时先等它
      const openPay = (mode, tier = null, reason = null) => {
        setPayTier(tier)
        setPayReason(reason)
        const go = () => { setView({ mode: 'market' }); setPayOpen(mode) }
        const next = { type: 'pay', mode, tier, reason }
        if (meLoadedRef.current) {
          if (!me) startPair(next)
          else go()
          return
        }
        meTaskRef.current.then((account) => { if (!account) startPair(next); else go() })
      }
      // 付款成功:刷新账户(积分 / 会员状态)并提示;条幅与弹窗都已收起
      const onPaid = (kind) => {
        setPayOpen(null)
        setPayReason(null)
        reloadMe()
        setNotice({ kind: 'success', text: T(kind === 'member' ? 'paySuccessMember' : 'paySuccessPoints') })
      }
      // 二维码被 CSP 挡住时:在系统浏览器里打开站点支付页(宿主只放行站点地址)
      const openPayInBrowser = (url) => api('open-url', { url }).catch((error) => setNotice({ kind: 'error', text: error.code === 'NETWORK' ? T('errorNetwork') : error.message }))

      // 发布技能:没登录先走配对登录,登录后(next.type === 'publish')自动接着检查。页面刚打开账户信息还没回来时
      // 先让按钮转圈等它,再决定是去登录还是检查(不弹窗)
      const openPublish = () => {
        if (meLoadedRef.current) {
          if (!me) startPair({ type: 'publish' })
          else runPublishCheck()
          return
        }
        const seq = ++prepSeq.current
        setView({ mode: 'market' })
        setPublishPrep({ status: 'checking', checks: {} })
        meTaskRef.current.then((account) => {
          if (seq !== prepSeq.current) return
          setPublishPrep({ status: 'idle', checks: {} })
          if (!account) startPair({ type: 'publish' })
          else runPublishCheck()
        })
      }

      // 检查本地技能:按钮转圈期间不弹窗;检查完弹窗一打开就是最终列表。整体失败(宿主/网络不通)不弹窗,原因放提示条
      const runPublishCheck = () => {
        setView({ mode: 'market' })
        const seq = ++prepSeq.current
        const names = installedRef.current.map((skill) => skill.normalizedName)
        if (names.length === 0) { setPublishPrep({ status: 'idle', checks: {} }); setPublishOpen(true); return }
        setPublishPrep({ status: 'checking', checks: {} })
        api('publish-inspect-all', { names })
          .then((data) => {
            if (seq !== prepSeq.current) return
            setPublishPrep({ status: 'idle', checks: publishChecks(names, data.result?.results ?? {}) })
            setPublishOpen(true)
          })
          .catch((failure) => {
            if (seq !== prepSeq.current) return
            setPublishPrep({ status: 'idle', checks: {} })
            setNotice({ kind: 'error', text: failure?.code === 'NETWORK' ? T('errorNetwork') : T('errorGeneric', { error: failure?.message || T('publishFailed') }) })
          })
      }

      // 「我的发布」开关:开着时列表只看自己发布的技能,再点一次恢复。没登录先走配对登录(登录后 next.type === 'mine' 自动打开);
      // 账户还没回来时先等它,再决定是去登录还是直接打开
      const toggleMine = () => {
        if (mine) { setMine(false); return }
        if (meLoadedRef.current) {
          if (!me) startPair({ type: 'mine' })
          else setMine(true)
          return
        }
        meTaskRef.current.then((account) => { if (!account) startPair({ type: 'mine' }); else setMine(true) })
      }

      const handleInstallError = async (error, skill) => {
        const next = { type: 'unlock', name: skill.normalizedName, title: skill.name, id: skill.id, price: skill.price }
        if (error.code === 'UNAUTHORIZED') { setMe(null); writeMeCache(null); await startPair(next); return }
        if (error.code === 'NEED_PURCHASE') {
          // 账户还没回来先等它,别把已登录用户送去配对登录;没登录先登录(登录后接着弹解锁确认)
          const account = meLoadedRef.current ? me : await meTaskRef.current
          if (!account) await startPair(next)
          else await openUnlock(skill)
          return
        }
        if (error.code === 'DOWNLOAD_LIMITED') {
          setNotice({ kind: 'warn', text: T('noticeLimit'), link: { kind: 'skill', name: skill.normalizedName } })
          openPay('member', 'GOLD', 'download_limit')
          return
        }
        setNotice({ kind: 'error', text: error.code === 'NETWORK' ? T('errorNetwork') : T('errorGeneric', { error: error.message }) })
      }

      // 付费未解锁:弹插件内的解锁确认(扣积分并安装,不跳官网);已安装列表的「更新」拿不到 id/价格,先补查详情
      const openUnlock = async (skill) => {
        const full = skill.id ? skill : await api('detail', { name: skill.normalizedName })
          .then((data) => ({ ...skill, id: data.detail?.id, price: data.detail?.price ?? skill.price, name: data.detail?.name ?? skill.name }))
          .catch(() => skill)
        setUnlockTarget(full)
      }
      // 登录前点的是付费技能的「N积分」:登录后先试装(会员覆盖的直接装上),没权限再弹解锁确认
      const unlockAfterLogin = (target) => {
        api('install', { name: target.name })
          .then((data) => onInstalled(data.result, target.title))
          .catch((error) => {
            if (error.code === 'NEED_PURCHASE') { setUnlockTarget({ normalizedName: target.name, name: target.title, id: target.id, price: target.price }); return }
            if (error.code === 'UNAUTHORIZED') { setMe(null); writeMeCache(null); startPair(target); return }
            setNotice({ kind: 'error', text: error.code === 'NETWORK' ? T('errorNetwork') : error.message })
          })
      }
      // 解锁成功:purchase 已扣积分并装好,刷新账户(余额)/购买清单/已安装目录
      const onPurchased = (data, skill) => {
        setUnlockTarget(null)
        setNotice({ kind: 'success', text: T('buyDone', { title: skill.name, path: data.result?.path ?? '' }) })
        maybeAutoOpenStarGuide(data.result, installedNames.length)
        loadInstalled()
        reloadMe()
      }
      const installSkill = async (skill) => {
        const name = skill.normalizedName
        if (busy.includes(name)) return
        setBusy((list) => [...list, name])
        try {
          const payload = { name, update: installedNames.includes(name) }
          if (skill.market === 'skillhub') {
            payload.market = 'skillhub'
            payload.slug = skill.slug
            if (skill.namespace) payload.namespace = skill.namespace
          }
          const data = await api('install', payload)
          onInstalled(data.result, skill.name || skill.title || name)
        } catch (error) {
          await handleInstallError(error, skill)
        } finally {
          setBusy((list) => list.filter((item) => item !== name))
        }
      }

      const openSite = async (kind, name, target = null) => {
        const payload = kind === 'skill' ? { kind, name } : { kind }
        if (kind === 'skill' && target?.market === 'skillhub') {
          payload.market = 'skillhub'
          payload.slug = target.slug || name
          if (target.namespace) payload.namespace = target.namespace
        }
        try { await api('open-external', payload) } catch (error) {
          setNotice({ kind: 'error', text: error.code === 'NETWORK' ? T('errorNetwork') : T('errorGeneric', { error: error.message }) })
        }
      }

      const uninstallSkill = async (skill) => {
        const name = skill.normalizedName
        if (busy.includes(name)) return
        setBusy((list) => [...list, name])
        try {
          await api('uninstall', { name })
          setNotice({ kind: 'success', text: T('noticeUninstalled', { title: skill.title || name }) })
          loadInstalled()
          if (fileTarget && fileTarget.name === name) setFileTarget(null)
        } catch (error) {
          setNotice({ kind: 'error', text: error.code === 'NETWORK' ? T('errorNetwork') : T('errorGeneric', { error: error.message }) })
        } finally {
          setBusy((list) => list.filter((item) => item !== name))
        }
      }

      // 挂载:账户 / 分类 / 已安装
      useEffect(() => {
        let cancelled = false
        meLoadedRef.current = false
        const cachedMe = readMeCache()
        if (!cancelled && cachedMe) setMe(cachedMe) // 登录态/积分先显缓存,回来的是新数据再覆盖
        meTaskRef.current = api('me')
          .then((data) => { const account = data.user ? data : null; writeMeCache(account); if (!cancelled) setMe(account); return account })
          .catch(() => { if (!cancelled) setMe(null); return null })
          .finally(() => { if (!cancelled) meLoadedRef.current = true })
        api('skillhub-me')
          .then((data) => { if (!cancelled) setHubMe(data.user ? { user: data.user, loggedInAt: data.loggedInAt ?? null } : null) })
          .catch(() => {})
        loadInstalled()
        return () => { cancelled = true }
      }, [])

      // 分类随勾选的来源变化重取;两个来源都开时由宿主按显示名合并。
      useEffect(() => {
        if (sources.length === 0) { setCategories([]); return undefined }
        let cancelled = false
        setCategories([])
        api('categories', { sources })
          .then((data) => { if (!cancelled) setCategories(Array.isArray(data.categories) ? data.categories : []) })
          .catch(() => { if (!cancelled) setCategories([]) })
        return () => { cancelled = true }
      }, [sourcesKey])

      // 站点退出登录后,定时/回到前台时重新校验登录态,避免面板一直显示旧账号。
      useEffect(() => {
        if (typeof window === 'undefined') return undefined
        let stopped = false
        const check = () => {
          if (stopped || (typeof document !== 'undefined' && document.hidden)) return
          api('me')
            .then((data) => {
              if (stopped) return
              const account = data.user ? data : null
              writeMeCache(account)
              setMe(account)
            })
            .catch(() => {})
          if (!stopped) {
            api('skillhub-me')
              .then((data) => { if (!stopped) setHubMe(data.user ? { user: data.user, loggedInAt: data.loggedInAt ?? null } : null) })
              .catch(() => {})
          }
        }
        const timer = window.setInterval(check, 30000)
        const onFocus = () => check()
        const onVisible = () => { if (typeof document !== 'undefined' && !document.hidden) check() }
        window.addEventListener('focus', onFocus)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        return () => {
          stopped = true
          window.clearInterval(timer)
          window.removeEventListener('focus', onFocus)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        }
      }, [])

      // 登录后取购买列表(me 每次刷新都重取)
      useEffect(() => {
        if (!me) { setPurchases(null); return undefined }
        let cancelled = false
        api('purchases').then((data) => {
          if (cancelled) return
          setPurchases(new Set((Array.isArray(data.purchases) ? data.purchases : []).map((item) => item.normalizedName)))
        }).catch(() => { if (!cancelled) setPurchases(new Set()) })
        return () => { cancelled = true }
      }, [me])

      // 搜索防抖
      useEffect(() => {
        const timer = setTimeout(() => setDebounced(query.trim()), 300)
        return () => clearTimeout(timer)
      }, [query])

      // 市场列表(筛选变化整表重取)。从「我的发布」切回全部时,上一次的列表原样可用(已安装由渲染层隐藏):直接拿回来,不再等站点
      useEffect(() => {
        if (view.mode !== 'market') { listingCache.current = null; return undefined } // 离开市场页就作废:回来时(比如卸载完)要重取
        if (mine && !me) return undefined // 「我的发布」开着却没有账户:不按作者查,渲染层给登录提示
        if (!installedReady) return undefined // 已安装还没落地:等它,请求里要带上已安装名
        if (sources.length === 0) {
          setListing({ status: 'ready', skills: [], nextCursor: null, totalCount: 0, error: '' })
          return undefined
        }
        let cancelled = false
        const cacheKey = mineOn ? null : `${listKey}\u0000${reloadKey}` // 同一轮刷新、同一组筛选才算同一份
        const cached = cacheKey && listingCache.current?.key === cacheKey ? listingCache.current.listing : null
        // 首屏缓存:无条件浏览(默认排序、全部分类、无搜索)且已安装列表与缓存时一致 → 整份命中,不请求
        const unconditional = sources.length === 2 && !mineOn && debounced === '' && categoryId === '' && filter === 'all' && sort === SORTS[0] && reloadKey === 0
        // 首屏缓存:无条件浏览(默认排序、全部分类、无搜索)且已安装列表与缓存时一致 → 整份命中,不再自动刷新;
        // 翻页会把后续页累加进这份缓存,只有标题行的刷新按钮才真实重取
        const cacheUsable = unconditional && marketCache.current && listing.status === 'idle'
          && JSON.stringify(marketCache.current.installed) === JSON.stringify(installedRef.current)
        const marketHit = cacheUsable ? marketCache.current.listing : null
        if (marketHit) {
          setListing(marketHit)
          return undefined
        }
        if (cached) { if (!marketHit) setListing({ ...cached, status: 'ready' }) } // 翻页到一半的状态收成 ready
        else {
          if (!marketHit) setListing({ status: 'loading', skills: [], nextCursor: null, totalCount: 0, error: '' })
          api('list', listParams())
            .then((data) => {
              if (cancelled) return
              const next = { status: 'ready', skills: Array.isArray(data.skills) ? data.skills : [], nextCursor: data.nextCursor ?? null, totalCount: data.totalCount ?? 0, error: '' }
              if (cacheKey) listingCache.current = { key: cacheKey, listing: next }
              const warnings = Array.isArray(data.warnings) ? data.warnings : []
              if (warnings.length) {
                setNotice({
                  kind: 'warn',
                  text: T('sourceUnavailable', {
                    sources: warnings.map((item) => (item.market === 'skillhub' ? 'Skillhub' : 'SkillPie')).join(', '),
                  }),
                })
              }
              if (unconditional && warnings.length === 0) {
                try { sessionStorage.setItem(STORAGE_MARKET, JSON.stringify({ v: 4, day: marketDayKey(), skills: next.skills, nextCursor: next.nextCursor, totalCount: next.totalCount, installed: installedRef.current })) } catch {}
                marketCache.current = { listing: next, installed: installedRef.current, day: marketDayKey() }
              } else if (unconditional) {
                marketCache.current = null // 单源失败时的列表不完整，不能拿来做翻页累加缓存
              }
              setListing(next)
            })
            .catch((error) => {
              if (cancelled) return
              setListing({ status: 'error', skills: [], nextCursor: null, totalCount: 0, error: error.code === 'NETWORK' ? T('errorNetwork') : error.message })
            })
        }
        return () => { cancelled = true }
      }, [listKey, view.mode === 'market', reloadKey, installedReady])

      // 「最近收录」只在无条件浏览(无搜索、全部分类、全部价格、默认排序)时出现;刷新按钮也重取
      const latestVisible = view.mode === 'market' && sources.length > 0 && !mine && debounced === '' && categoryId === '' && filter === 'all' && sort === SORTS[0]
      const latestCacheRef = useRef(null) // 内存层:本次挂载里命中过就不用反复解析 sessionStorage
      useEffect(() => {
        if (!latestVisible || !installedReady) return undefined
        // reloadKey > 0 是用户点了刷新:绕过缓存强制重取;平时 1 小时内的缓存直接用
        const excluded = excludeInstalled()
        if (reloadKey === 0) {
          const hit = latestCacheRef.current ?? (() => {
            try {
              const raw = sessionStorage.getItem(STORAGE_LATEST)
              if (!raw) return null
              const parsed = JSON.parse(raw)
              if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.items) || parsed.sources !== sourcesKey || Date.now() - parsed.at > LATEST_TTL) return null
              return parsed
            } catch { return null }
          })()
          latestCacheRef.current = hit
          if (hit && hit.sources === sourcesKey && JSON.stringify(hit.installed) === JSON.stringify(excluded)) {
            setLatest({ status: 'ready', items: hit.items.slice(0, LATEST_PAGE), error: '' })
            return undefined
          }
        }
        let cancelled = false
        setLatest({ status: 'loading', items: [], error: '' })
        api('list', { sort: 'latest', limit: LATEST_FETCH, exclude: excluded, sources }) // 已安装的不放进来
          .then((data) => {
            if (cancelled) return
            const items = (Array.isArray(data.skills) ? data.skills : []).slice(0, LATEST_PAGE)
            setLatest({ status: 'ready', items, error: '' })
            try { sessionStorage.setItem(STORAGE_LATEST, JSON.stringify({ v: 1, at: Date.now(), items, installed: excluded, sources: sourcesKey })) } catch {}
            latestCacheRef.current = { v: 1, at: Date.now(), items, installed: excluded, sources: sourcesKey }
          })
          .catch((error) => {
            if (cancelled) return
            setLatest({ status: 'error', items: [], error: error.code === 'NETWORK' ? T('errorNetwork') : error.message })
          })
        return () => { cancelled = true }
      }, [latestVisible, reloadKey, installedReady, sourcesKey])

      // 进入已安装视图时重取
      useEffect(() => {
        if (view.mode === 'installed') loadInstalled()
      }, [view.mode === 'installed'])

      // 技能详情弹窗
      useEffect(() => {
        if (!skillTarget) return undefined
        const name = skillTarget.name
        let cancelled = false
        setDetail({ name, market: detailMarket, status: 'loading', data: null, error: '' })
        const payload = detailMarket === 'skillhub'
          ? { market: 'skillhub', slug: detailSlug || name, ...(detailNamespace ? { namespace: detailNamespace } : {}) }
          : { name }
        api('detail', payload)
          .then((data) => { if (!cancelled) setDetail({ name, market: detailMarket, status: 'ready', data: data.detail ?? null, error: '' }) })
          .catch((error) => { if (!cancelled) setDetail({ name, market: detailMarket, status: 'error', data: null, error: error.code === 'NETWORK' ? T('errorNetwork') : error.message }) })
        return () => { cancelled = true }
      }, [detailName, detailMarket, detailSlug, detailNamespace, Boolean(skillTarget), detailTick])

      // SKILL.md 弹窗
      useEffect(() => {
        if (!fileTarget) return undefined
        const name = fileTarget.name
        let cancelled = false
        setFile({ name, status: 'loading', text: '', error: '' })
        api('skill-file', { name })
          .then((data) => { if (!cancelled) setFile({ name, status: 'ready', text: typeof data.text === 'string' ? data.text : '', error: '' }) })
          .catch((error) => { if (!cancelled) setFile({ name, status: 'error', text: '', error: error.code === 'NETWORK' ? T('errorNetwork') : error.message }) })
        return () => { cancelled = true }
      }, [fileName, Boolean(fileTarget)])

      // 配对登录:轮询直到 authorized / expired;窗口回到前台立刻查一次
      useEffect(() => {
        if (!flow || flow.type !== 'pair' || flowState !== 'waiting') return undefined
        let cancelled = false
        let timer = null
        let inFlight = false
        const code = flow.code
        const startedAt = Number(flow.startedAt) || Date.now()
        const tick = async () => {
          if (cancelled || inFlight) return
          if (Date.now() - startedAt > FLOW_TTL_MS) { writeFlow(null); setFlowState('expired'); return }
          inFlight = true
          let repeat = true
          try {
            const data = await api('pair-poll', { code })
            if (cancelled) return
            if (data.status === 'authorized') {
              repeat = false
              writeFlow(null)
              setFlowState('idle')
              setFlow(null)
              setMe(data.user ? { user: data.user, expiresAt: null, loggedInAt: Date.now() } : null)
              meLoadedRef.current = true
              setNotice({ kind: 'success', text: T('loginDone') })
              if (flow.next) {
                if (flow.next.type === 'publish') runPublishCheck()
                else if (flow.next.type === 'mine') setMine(true)
                else if (flow.next.type === 'pay') { setView({ mode: 'market' }); setPayTier(flow.next.tier || null); setPayReason(flow.next.reason || null); setPayOpen(flow.next.mode === 'member' ? 'member' : 'points') }
                else if (flow.next.type === 'unlock') unlockAfterLogin(flow.next)
              }
              api('me').then((fresh) => { if (!cancelled) setMe(fresh.user ? fresh : null) }).catch(() => {})
              return
            }
            if (data.status === 'expired') { repeat = false; writeFlow(null); setFlowState('expired') }
          } catch (error) {
            if (cancelled) return
            if (error.code !== 'NETWORK') { repeat = false; writeFlow(null); setFlowError(error.message); setFlowState('error') }
          } finally { inFlight = false }
          if (repeat && !cancelled) timer = setTimeout(tick, PAIR_TICK_MS)
        }
        const onFocus = () => { if (timer) { clearTimeout(timer); timer = null }; tick() }
        // 本次挂载里刚发起的等一小会儿再查;从 sessionStorage 恢复的(切 tab 回来)立刻查一次
        timer = setTimeout(tick, freshFlows.current.has(flowKey) ? 600 : 0)
        if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('focus', onFocus)
        return () => {
          cancelled = true
          if (timer) clearTimeout(timer)
          if (typeof window !== 'undefined' && window.removeEventListener) window.removeEventListener('focus', onFocus)
        }
      }, [flowKey, flowState])

      // 成功提示 6s 自动收起
      useEffect(() => {
        if (!notice || notice.kind !== 'success') return undefined
        const timer = setTimeout(() => setNotice(null), NOTICE_TTL_MS)
        return () => clearTimeout(timer)
      }, [notice])

      // 刷新:列表整表重取,账户与已安装目录也顺手对一遍
      const refresh = () => {
        setReloadKey((n) => n + 1)
        reloadMe()
        loadInstalled()
      }

      const moreInFlight = useRef(false)
      // 翻到的页累加进首屏缓存(仅无条件浏览且已安装列表没变时);刷新按钮重取后缓存整份替换
      const accumulateMarketCache = (next) => {
        if (sources.length !== 2) return
        if (mineOn || debounced !== '' || categoryId !== '' || filter !== 'all' || sort !== SORTS[0] || reloadKey !== 0) return
        if (!marketCache.current || JSON.stringify(marketCache.current.installed) !== JSON.stringify(installedRef.current)) return
        try { sessionStorage.setItem(STORAGE_MARKET, JSON.stringify({ v: 4, day: marketDayKey(), skills: next.skills, nextCursor: next.nextCursor, totalCount: next.totalCount, installed: marketCache.current.installed })) } catch {}
        marketCache.current = { ...marketCache.current, listing: next }
      }
      // 「精选技能」标题行的刷新按钮:真实重取第一页,整份替换列表与缓存(之前翻页累加的页一并丢弃)
      const refreshFeatured = () => {
        if (listing.status === 'loading' || listing.status === 'more') return
        setListing((prev) => ({ ...prev, status: 'more' }))
        api('list', listParams())
          .then((data) => {
            const next = { status: 'ready', skills: Array.isArray(data.skills) ? data.skills : [], nextCursor: data.nextCursor ?? null, totalCount: data.totalCount ?? 0, error: '' }
            listingCache.current = null
            const warnings = Array.isArray(data.warnings) ? data.warnings : []
            if (warnings.length) {
              setNotice({
                kind: 'warn',
                text: T('sourceUnavailable', {
                  sources: warnings.map((item) => (item.market === 'skillhub' ? 'Skillhub' : 'SkillPie')).join(', '),
                }),
              })
            }
            if (sources.length === 2 && warnings.length === 0) {
              try { sessionStorage.setItem(STORAGE_MARKET, JSON.stringify({ v: 4, day: marketDayKey(), skills: next.skills, nextCursor: next.nextCursor, totalCount: next.totalCount, installed: installedRef.current })) } catch {}
              marketCache.current = { listing: next, installed: installedRef.current, day: marketDayKey() }
            } else if (sources.length === 2) {
              marketCache.current = null
            }
            setListing(next)
          })
          .catch((error) => {
            setListing((prev) => ({ ...prev, status: 'ready' }))
            setNotice({ kind: 'error', text: error.code === 'NETWORK' ? T('errorNetwork') : T('errorGeneric', { error: error.message }) })
          })
      }
      const loadMore = () => {
        if (moreInFlight.current || listing.status !== 'ready' || !listing.nextCursor) return
        const cursor = listing.nextCursor
        moreInFlight.current = true
        setListing((prev) => ({ ...prev, status: 'more' }))
        api('list', listParams(cursor))
          .then((data) => {
            // 翻页状态在请求期间只可能从 ready→more(单飞守卫),闭包里的 listing.skills 就是请求前的整份
            const next = {
              status: 'ready',
              skills: appendUnique(listing.skills, data.skills),
              nextCursor: data.nextCursor ?? null,
              totalCount: data.totalCount ?? listing.totalCount,
              error: '',
            }
            setListing(next)
            accumulateMarketCache(next)
          })
          .catch((error) => {
            setListing((prev) => ({ ...prev, status: 'ready' }))
            setNotice({ kind: 'error', text: error.code === 'NETWORK' ? T('errorNetwork') : T('errorGeneric', { error: error.message }) })
          })
          .finally(() => { moreInFlight.current = false })
      }
      // 滚到底自动取下一页:列表末尾放一个哨兵,进入视口(提前 240px)就加载。换了一批列表、翻了一页都重挂观察器——
      // 新观察器会立刻回调一次,首屏没铺满时能接着往下取;环境没有 IntersectionObserver 时退回「加载更多」按钮。
      const sentinelRef = useRef(null)
      const loadMoreRef = useRef(null)
      loadMoreRef.current = loadMore
      const hasMore = !!listing.nextCursor
      const marketVisible = view.mode === 'market'
      const autoPaging = typeof IntersectionObserver !== 'undefined'
      useEffect(() => {
        if (!hasMore || !marketVisible || !autoPaging) return undefined
        const observer = new IntersectionObserver((entries) => {
          if (entries.some((entry) => entry.isIntersecting)) loadMoreRef.current()
        }, { rootMargin: '240px 0px' })
        if (sentinelRef.current) observer.observe(sentinelRef.current)
        return () => observer.disconnect()
      }, [hasMore, marketVisible, autoPaging, listKey, reloadKey, listing.nextCursor, listing.skills.length])
      // ── 渲染 ──
      // 未登录/购买清单还没回来时一律按「未购买」处理:付费技能显示「N积分」,点了先登录再弹解锁确认
      const cardView = (skill) => ({ busy: busy.includes(skill.normalizedName), installed: installedNames.includes(skill.normalizedName), purchased: purchases ? purchases.has(skill.normalizedName) : false })
      // 账户区:SkillPie 登录后显示会员 / 积分 / 头像昵称,SkillHub 登录后显示账号胶囊,
      // 任一账号未登录时保留统一的「登录」按钮。
      const accountBar = h(AccountBar, null,
        me ? h(AccountMenu, { user: me.user, onOpenSite: (kind) => openSite(kind || 'site'), onOpenPay: openPay, onOpenStar: openStarGuide, onNotice: setNotice, onRefresh: reloadMe }) : null,
        hubMe ? h(HubAccountChip, { user: hubMe.user, onClick: () => openLogin('skillhub') }) : null,
        (!me || !hubMe)
          ? h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', onClick: () => openLogin(me ? 'skillhub' : 'skillpie') }, T('login'))
          : null)

      const flowStrip = (() => {
        if (!flow) return null
        // 付款弹窗开着时它自己就是付款界面,条幅只在弹窗关掉后充当「继续付款」入口
        if (flow.type === 'pay' && payOpen === flow.mode) return null
        if (flow.type === 'pair') {
          if (flowState === 'starting') return h('div', { className: 'dsh-skillhub-strip', role: 'status' }, SPINNER, h('span', { className: 'dsh-skillhub-strip-text' }, T('pairStarting')))
          if (flowState === 'waiting') {
            const nextText = { publish: T('pairWaitingForPublish'), mine: T('pairWaitingForMine') }
            const text = flow.next ? (nextText[flow.next.type] ?? T('pairWaitingWithNext', { title: flow.next.title })) : T('pairWaiting')
            return h('div', { className: 'dsh-skillhub-strip', role: 'status' },
              SPINNER,
              h('span', { className: 'dsh-skillhub-strip-text' }, text),
              flow.loginUrl ? h('a', { className: `dsh-skillhub-link${flow.opened ? '' : ' dsh-skillhub-link-strong'}`, href: flow.loginUrl, target: '_blank', rel: 'noreferrer noopener' }, T(flow.opened ? 'pairOpen' : 'pairNotOpened')) : null,
              h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', onClick: dismissFlow }, T('cancel')))
          }
          return h('div', { className: `dsh-skillhub-strip${flowState === 'error' ? ' dsh-skillhub-strip-error' : ' dsh-skillhub-strip-warn'}`, role: 'status' },
            h('span', { className: 'dsh-skillhub-strip-text' }, flowState === 'error' ? T('pairFailed', { error: flowError }) : T('pairExpired')),
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', onClick: () => startPair(flow.next) }, T('loginAgain')),
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-icon', 'aria-label': T('dismiss'), title: T('dismiss'), onClick: dismissFlow }, '×'))
        }
        // 付款进行中(弹窗被关掉了):条幅上留「继续付款」;轮询在弹窗里,条幅只负责入口与取消
        if (flow.type === 'pay') {
          const isMember = flow.mode === 'member'
          return h('div', { className: 'dsh-skillhub-strip', role: 'status' },
            SPINNER,
            h('span', { className: 'dsh-skillhub-strip-text' }, T('payStripWaiting', { title: T(isMember ? 'payMemberTitle' : 'payRechargeTitle') })),
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-primary', onClick: () => { setView({ mode: 'market' }); setPayOpen(isMember ? 'member' : 'points') } }, T('payResume')),
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', onClick: () => { api('order-cancel', { orderNo: flow.orderNo }).catch(() => {}); dismissFlow() } }, T('cancel')))
        }
        return null
      })()

      const noticeStrip = notice
        ? h('div', { className: `dsh-skillhub-strip dsh-skillhub-strip-${notice.kind}`, role: 'status' },
          h('span', { className: 'dsh-skillhub-strip-text' }, notice.text),
          notice.link ? h('a', { className: 'dsh-skillhub-link', href: '#', onClick: (event) => { event.preventDefault(); openSite(notice.link.kind, notice.link.name) } }, T('openSite')) : null,
          notice.kind === 'success' ? null : h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-icon', 'aria-label': T('dismiss'), title: T('dismiss'), onClick: () => setNotice(null) }, '×'))
        : null

      let body
      if (view.mode === 'installed') {
        body = h(InstalledList, { skills: installedList, busy, onOpenFile: (skill) => setFileTarget({ name: skill.normalizedName }), onUpdate: (skill) => installSkill(skill), onUninstall: uninstallSkill, onBack: () => setView({ mode: 'market' }) })
      } else {
        const refreshButton = h('button', {
          type: 'button',
          className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-icon',
          'aria-label': T('refresh'),
          title: T('refresh'),
          onClick: refresh,
        }, ICON_REFRESH)
        const skillTools = [
          h('div', { key: 'filters', className: 'dsh-skillhub-segment', role: 'group', 'aria-label': T('filterLabel') },
            FILTERS.map((item) => h('button', { key: item, type: 'button', className: 'dsh-skillhub-pill', 'aria-pressed': filter === item ? 'true' : 'false', onClick: () => setFilter(item) }, T(`filter${cap(item)}`)))),
          h('button', { key: 'installed', type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-skill-installed-toggle', title: T('installedTitle'), onClick: () => setView({ mode: 'installed' }) }, T('installedTitle')),
          h('button', { key: 'mine', type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', 'aria-pressed': mine ? 'true' : 'false', disabled: !sources.includes('skillpie'), title: T(!sources.includes('skillpie') ? 'sourceNeedsSkillpie' : mine ? 'mineOnHint' : 'mineHint'), onClick: toggleMine }, T('mine')),
          h('button', { key: 'publish', type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-primary', disabled: flowState === 'starting' || publishPrep.status === 'checking', 'aria-busy': publishPrep.status === 'checking' ? 'true' : 'false', onClick: openPublish },
            publishPrep.status === 'checking' ? SPINNER : T('publish'),
            publishPrep.status === 'checking' ? T('publishCheckingAll') : null),
        ]
        const sourceCheck = (key, labelKey, checked, onChange) => h('label', { key, className: 'dsh-skillhub-source' },
          h('input', { type: 'checkbox', checked, onChange: () => onChange() }),
          h('span', null, T(labelKey)))
        const sourceRow = h('div', { className: 'dsh-skillhub-sources', role: 'group', 'aria-label': T('sourceLabel') },
          sourceCheck('all', 'sourceAll', sources.length === 2, toggleAllSources),
          sourceCheck('skillpie', 'sourceSkillpie', sources.includes('skillpie'), () => toggleSource('skillpie')),
          sourceCheck('skillhub', 'sourceSkillhub', sources.includes('skillhub'), () => toggleSource('skillhub')))
        const toolbar = h('div', { className: 'dsh-skillhub-toolbar', role: 'search' },
          h('div', { className: 'dsh-skillhub-searchbox' }, ICON_SEARCH,
            h('input', { type: 'search', className: 'dsh-skillhub-search', value: query, placeholder: T('searchPlaceholder'), 'aria-label': T('searchLabel'), onChange: (event) => setQuery(event.target.value) })),
          // 刷新紧跟搜索框;搜索框吃掉工具条剩余宽度(不再放 spacer 与它分摊)
          refreshButton,
          ...skillTools)
        // 分类不用下拉,直接平铺在工具条下一行;站点给了计数就带在名字后面(通用技能(1.2k)),「全部」是各分类之和
        // 胶囊文字 = 分类名 + 半角括号的计数。括号单独放 span、标 lang="en" 并把西文字体排前面:
        // 在中文环境里系统会按中文标点渲染半角括号(两侧留白大、看着像全角),这样才是紧凑的西文括号
        const chipLabel = (name, n) => {
          const k = kCount(n)
          if (!k) return name
          const [open, close] = T('categoryCount', { name: '\u0000', n: '\u0001' }).split('\u0000')
          const [before, after] = (close || '').split('\u0001')
          return [
            name,
            h('span', { key: 'count', className: 'dsh-skillhub-chip-count', lang: 'en' }, `${before}${k}${after}`),
          ]
        }
        // 分类行:「全部」固定在左端不参与滚动,其余分类放在横向滚动条里(宽度不够时滑动,不换行);排序入口在行最右侧
        const sortBox = h('div', { className: 'dsh-skillhub-selectbox' },
          h('select', { className: 'dsh-skillhub-select', value: sort, 'aria-label': T('sortLabel'), onChange: (event) => setSort(event.target.value) },
            SORTS.map((item) => h('option', { key: item, value: item }, T(`sort${cap(item)}`)))),
          SELECT_CHEVRON)
        const allCategoriesCount = categories.length > 0 && categories.every((item) => Number.isFinite(item.skillCount))
          ? categories.reduce((sum, item) => sum + Number(item.skillCount), 0)
          : null
        const skillCategoryRow = h('div', { className: 'dsh-skillhub-categories', role: 'group', 'aria-label': T('categoryLabel') },
          categories.length
            ? [
              h('button', { key: 'all', type: 'button', className: 'dsh-skillhub-chip dsh-skillhub-chip-all', 'aria-pressed': categoryId === '' ? 'true' : 'false', onClick: () => setCategoryId('') }, chipLabel(T('allCategories'), allCategoriesCount)),
              h('div', { key: 'scroll', className: 'dsh-skillhub-category-scroll' },
                categories.map((item) => h('button', { key: item.id, type: 'button', className: 'dsh-skillhub-chip', 'aria-pressed': categoryId === item.id ? 'true' : 'false', onClick: () => setCategoryId(item.id) }, chipLabel(item.displayName || item.name, item.skillCount)))),
            ]
            : null,
          h('div', { className: 'dsh-skillhub-categories-end' }, sortBox))
        // 「最近收录」横向栏(只在无条件浏览时出现)
        const rail = latestVisible
          ? h(LatestRail, { latest, view: cardView, onOpen: (item) => setSkillTarget({ name: item.normalizedName, market: item.market, slug: item.slug, namespace: item.namespace }), onInstall: installSkill, onRetry: () => setReloadKey((n) => n + 1) })
          : null
        // 渲染时再按已安装过滤一次:刚装上的卡片立刻消失,列表不用整表重取;「我的发布」不剔
        const visibleSkills = mineOn ? listing.skills : listing.skills.filter((skill) => !installedNames.includes(skill.normalizedName))
        let content
        if (listing.status === 'loading' || listing.status === 'idle') content = h(State, { title: T('loading') }, SPINNER)
          else if (listing.status === 'error') {
            content = h(State, { title: listing.error, hint: T('errorNetwork') },
              h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', onClick: () => setReloadKey((n) => n + 1) }, T('retry')))
          } else if (mine && !me) {
            // 开关开着但账户没了(登录失效):不按作者查,登录后接着看
            content = h(State, { title: T('mineNeedLogin') })
          } else if (sources.length === 0) {
            content = h(State, { title: T('sourceEmptyTitle'), hint: T('sourceEmptyHint') })
          } else if (visibleSkills.length === 0 && !hasMore) {
            // 空列表:「我的发布」还没发过 / 条件没匹配上;无条件浏览却空了,多半是能装的都装了
            const scoped = debounced !== '' || categoryId !== ''
            content = h(State, {
              title: T(mine ? 'mineEmptyTitle' : 'emptyTitle'),
              hint: T(mine ? 'mineEmptyHint' : scoped || installedNames.length === 0 ? 'emptyHint' : 'hiddenInstalledHint'),
            })
          } else {
            // 取回的一页全被剔掉(都是已安装)而还有下一页:先转圈,哨兵照常挂在列表末尾,进入视口就接着取
            content = h('div', { className: 'dsh-skillhub-section' },
              visibleSkills.length
                ? h('ul', { className: 'dsh-skillhub-cards', 'aria-busy': listing.status === 'more' ? 'true' : 'false' },
                  visibleSkills.map((skill) => h(SkillCard, { key: `${skill.market || 'skillpie'}:${skill.normalizedName}`, skill, view: cardView(skill), onOpen: (item) => setSkillTarget({ name: item.normalizedName, market: item.market, slug: item.slug, namespace: item.namespace }), onInstall: installSkill })))
                : h(State, { title: T('loading') }, SPINNER),
              hasMore
                ? (autoPaging
                  ? [
                    h('div', { key: 'sentinel', ref: sentinelRef, className: 'dsh-skillhub-sentinel', 'aria-hidden': 'true' }),
                    listing.status === 'more' ? h('div', { key: 'more', className: 'dsh-skillhub-list-foot' }, SPINNER, T('loading')) : null,
                  ]
                  : h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm', disabled: listing.status === 'more', onClick: loadMore }, T(listing.status === 'more' ? 'loading' : 'loadMore')))
                : h('div', { className: 'dsh-skillhub-list-foot' }, T('endOfList')))
          }
        // 分页列表在无条件浏览时冠以「精选技能」板块标题(与「最近收录」呼应;搜索/分类等条件下不冠名)
        body = [sourceRow, toolbar, skillCategoryRow, rail,
          ...(latestVisible ? [h('div', { key: 'featured-head', className: 'dsh-skillhub-featured-head' },
            h('h3', { className: 'dsh-skillhub-section-title' }, T('featuredTitle')),
            h('button', { type: 'button', className: 'dsh-skillhub-button dsh-skillhub-button-sm dsh-skillhub-button-icon', 'aria-label': T('featuredRefresh'), title: T('featuredRefresh'), disabled: listing.status === 'loading' || listing.status === 'more', onClick: refreshFeatured }, ICON_REFRESH))] : []),
          content]
      }

      const publishDialog = publishOpen
        ? h(PublishDialog, {
          categories,
          skills: installedList,
          checks: publishPrep.checks,
          onClose: () => setPublishOpen(false),
          onPublished: () => { setReloadKey((n) => n + 1); loadInstalled() },
          onNeedLogin: () => { setPublishOpen(false); setMe(null); startPair({ type: 'publish' }) },
          onOpenDetail: (name) => { if (name) setSkillTarget({ name, market: 'skillpie' }) },
        })

        : null
      // 充值 / 会员弹窗:flow 里有同 mode 的待付款订单就是「继续付款」(带上订单直接进付款页)
      const payDialog = payOpen
        ? h(PayDialog, {
          key: payOpen, // 充值 ↔ 会员切换要重新挂载,不沿用上一个弹窗的选档 / 订单状态
          mode: payOpen,
          initialTier: payTier,
          user: me?.user,
          resume: flow?.type === 'pay' && flow.mode === payOpen ? flow : null,
          onClose: () => { setPayOpen(null); setPayReason(null) },
          onPaid,
          onOpenExternal: openPayInBrowser,
          onFlowChange: (entry) => { writeFlow(entry); setFlow(entry) },
          reason: payReason,
        })
        : null
      // 解锁确认弹窗:「去充值」/「去开通」先关掉它再开付款弹窗(两个弹窗不同时开)
      const unlockDialog = unlockTarget
        ? h(UnlockDialog, {
          key: unlockTarget.normalizedName, // 换一个技能重新挂载,不沿用上一个的错误状态
          skill: unlockTarget,
          user: me?.user,
          onClose: () => setUnlockTarget(null),
          onDone: onPurchased,
          onRefresh: reloadMe,
          onNeedLogin: () => { const { normalizedName, name, id, price } = unlockTarget; setUnlockTarget(null); setMe(null); startPair({ type: 'unlock', name: normalizedName, title: name, id, price }) },
          onOpenPay: (mode, tier) => { setUnlockTarget(null); openPay(mode, tier || null, mode === 'member' ? 'unlock_member' : null) },
        })
        : null
      const skillDialog = skillTarget
        ? h(SkillDetailDialog, {
          key: `${skillTarget.market || 'skillpie'}:${skillTarget.name}`,
          detail: detail && detail.name === skillTarget.name && (detail.market || 'skillpie') === (skillTarget.market || 'skillpie') ? detail : { name: skillTarget.name, status: 'loading', data: null, error: '' },
          view: detail?.data ? cardView(detail.data) : { busy: false, installed: false, purchased: false },
          onClose: () => setSkillTarget(null),
          onInstall: installSkill,
          onOpenSite: (kind, name) => openSite(kind, name, skillTarget),
        })
        : null
      const fileDialog = fileTarget
        ? h(SkillFileDialog, {
          key: fileTarget.name,
          fileName: fileTarget.name,
          file,
          onClose: () => setFileTarget(null),
        })
        : null
      const loginDialog = loginOpen
        ? h(LoginDialog, {
          me: me?.user ?? null,
          hubUser: hubMe?.user ?? null,
          initialTab: loginInitialTab,
          onClose: () => setLoginOpen(false),
          onSkillPieLogin: () => { setLoginOpen(false); startPair(null) },
          onHubAccount: (account) => setHubMe(account),
        })
        : null
      // 页面 = 页头(标题 + 账户区)+ 滚动体;弹窗挂在页面根上(不随滚动裁切)。
      // 市场视图:工具条 → 分类行 → 流程/提示条 → 最新发布 → 列表;其余视图自带头部行,提示条放在内容后面。
      // 市场视图:工具条/分类行钉在顶部不滚动,流程/提示条与内容区单独滚动;其余视图整体滚动。
      const inner = view.mode === 'market'
        ? (() => {
          const [marketSources, marketToolbar, marketCategories, marketRail, marketFeaturedHead, marketContent] = body
          return {
            fill: true,
            pinned: [marketSources, marketToolbar, marketCategories],
            scroll: [flowStrip, noticeStrip, marketRail, marketFeaturedHead, marketContent],
          }
        })()
        : { fill: false, pinned: [], scroll: [body, flowStrip, noticeStrip] }
      const containerClass = inner.fill ? 'dsh-skillhub dsh-skillhub--fill' : 'dsh-skillhub'
      return h('div', { className: 'dsh-skillhub-page' },
        h('header', { className: 'dsh-skillhub-head' },
          h('span', { className: 'dsh-skillhub-head-mark' }, h(SkillmaketLogo, { size: 22 })),
          h('div', { className: 'dsh-skillhub-head-title' }, T('pageTitle')),
          h('div', { className: 'dsh-skillhub-head-subtitle' }, T('pageSubtitle')),
          accountBar),
        h('div', { className: inner.fill ? 'dsh-skillhub-body dsh-skillhub-body--fill' : 'dsh-skillhub-body' },
          h('div', { className: containerClass },
            ...inner.pinned,
            inner.fill
              ? h('div', { className: 'dsh-skillhub-scroll' }, ...inner.scroll)
              : inner.scroll,
            publishDialog, payDialog, unlockDialog, skillDialog, fileDialog, loginDialog)))
    }

    return {
      name: NS,
      Page: SkillmaketSection,
      inject: ['slots', 'locale', 'inputTriggers'],
      apply(ctx) {
        T = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-skillmaket: dictionaries')
        ctx.effect(() => installStyles(typeof document !== 'undefined' ? document : { getElementById: () => ({}), createElement: () => ({}), head: { appendChild: () => {} } }), 'dsh-skillmaket: styles')
        // 侧栏「技能市场」面板:main 是 keyed 槽(切走即卸载),panellist 供侧栏列表与收起态图标
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_KEY, locale: NS }, SkillmaketSection))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_KEY,
          order: PANEL_ORDER,
          label: () => T('tabTitle'),
          locale: NS,
        }, SkillmaketGlyph))
        // 斜杠菜单点开的快捷详情弹窗:挂全局浮层(对话页没有插件 tab 可依托)
        ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
          name: OVERLAY_SLOT,
          id: 'dsh-skillmaket-overlay',
          order: 25,
          locale: NS,
        }, SkillmaketOverlayHost))
        // 「/」触发源:输入 /关键词 搜技能市场,候选排在宿主「技能」组(已安装)后面;
        // 点候选不往输入框插字,直接弹上面的快捷详情。旧宿主没有该服务就静默跳过。
        try {
          const triggers = ctx.get('inputTriggers')
          if (triggers && typeof triggers.registerSource === 'function') {
            ctx.effect(() => triggers.registerSource({
              trigger: '/',
              name: 'skillmaket',
              order: 3, // 宿主「指令」0/1、「技能」2,市场组排最后
              showGroupTitle: false, // 组标题画不出来(slash.menu 字典归宿主),每组候选自带 section 行
              async candidates(_session, req) {
                const query = (req.query || '').trim()
                if (!query) return [] // 空查询不出市场候选(空态列表会淹没已安装技能)
                const exclude = await installedNames()
                if (req.signal.aborted) return []
                const data = await api('list', { query, limit: 6, exclude }, req.signal)
                return (Array.isArray(data.skills) ? data.skills : []).map((skill) => ({
                  name: skill.normalizedName,
                  label: skill.name,
                  description: skill.description || '',
                  section: T('slashGroup'),
                  value: skill.normalizedName,
                  market: skill.market,
                  slug: skill.slug,
                  namespace: skill.namespace,
                }))
              },
              onPick(pick) {
                if (pick.action !== 'pick') return undefined
                openSkillOverlay({
                  normalizedName: pick.candidate.value,
                  name: pick.candidate.label || pick.candidate.name,
                  market: pick.candidate.market,
                  slug: pick.candidate.slug,
                  namespace: pick.candidate.namespace,
                })
                return 'handled'
              },
            }), 'dsh-skillmaket: slash source')
          }
        } catch { /* 没有 inputTriggers 服务(老宿主/桩)就只保留 tab */ }
      },
    }
  },
})
