// 两个入口共用工具目录，避免原生插件与 API 小工具的参数发生漂移。
const empty = () => ({ type: 'object', properties: {}, additionalProperties: false });

export const TOOL_DEFINITIONS = [
  { name: 'douyin_open', description: '打开抖音网页版推荐流。需要登录或验证时交给用户操作。', parameters: empty() },
  {
    name: 'douyin_search',
    description: '在抖音网页版搜索关键词，并返回当前可见结果。',
    parameters: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 300, description: '要搜索的关键词，不能为空，最多 300 字。' } }, required: ['query'], additionalProperties: false },
  },
  {
    name: 'douyin_open_video',
    description: '打开刚刚读取的搜索结果，或用户提供的抖音公开视频链接。index 与 url 至少提供一个。',
    parameters: {
      type: 'object',
      properties: {
        index: { type: 'integer', minimum: 0, description: '已读取搜索结果中的 index。' },
        url: { type: 'string', description: 'https://www.douyin.com/video/作品ID 公开链接。' },
      },
      additionalProperties: false,
    },
  },
  { name: 'douyin_next', description: '切换到下一条抖音视频，并返回切换后的状态。', parameters: empty() },
  { name: 'douyin_previous', description: '切换到上一条抖音视频，并返回切换后的状态。', parameters: empty() },
  { name: 'douyin_status', description: '读取抖音当前页面、可见文字与播放状态。文字不能代替视频画面内容。', parameters: empty() },
  {
    name: 'douyin_observe',
    description: '观察当前视频一小段时间，采集画面和播放状态。只有支持图像输入的模型才能理解画面。',
    parameters: { type: 'object', properties: { seconds: { type: 'number', minimum: 1, maximum: 16, description: '观察秒数，默认 3 秒，范围 1 到 16 秒。' }, frames: { type: 'integer', minimum: 1, maximum: 8, description: '这次要几张画面，默认 3 张；间隔＝秒数÷(张数-1)。' } }, additionalProperties: false },
  },
  { name: 'douyin_screenshot', description: '获取当前抖音可见画面，供支持图像输入的模型查看。', parameters: empty() },
  { name: 'douyin_pause', description: '暂停当前抖音视频。', parameters: empty() },
  { name: 'douyin_play', description: '播放当前抖音视频，并返回实际播放状态。', parameters: empty() },
  {
    name: 'douyin_remember',
    description: '把用户明确要求记住的内容写入与 QQ 机器人互通的记忆。不要保存凭据或推测为事实的内容。',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', minLength: 1, maxLength: 4000, description: '需要记住的内容，不能为空，最多 4000 字。' },
        kind: { type: 'string', maxLength: 40, description: '可选记忆类型，最多 40 字，由共享记忆适配器处理。' },
      },
      required: ['content'],
      additionalProperties: false,
    },
  },
  {
    name: 'douyin_recall',
    description: '检索与 QQ 机器人互通的既有记忆。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 300, description: '可选检索词，最多 300 字。空查询不读取 QQ 聊天历史。' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '返回条数，默认由适配器决定，范围 1 到 20。' },
      },
      additionalProperties: false,
    },
  },
  { name:'douyin_chat_contacts',description:'读取本机抖音私信联系人元数据并核对关注关系，不读取其他会话正文。',parameters:empty() },
  { name:'douyin_chat_status',description:'读取私信自动回复的许可名单、运行状态、预算和暂停原因。',parameters:empty() },
  { name:'douyin_chat_start',description:'按已核对的本机许可名单启动私信自动回复，只处理启动后新消息。需要用户明确要求启动，不修改许可名单。',parameters:empty() },
  { name:'douyin_chat_stop',description:'停止正在运行的私信自动回复，取消待生成回复并保留发送核对记录。',parameters:empty() },
  {
    name:'douyin_chat_read',description:'读取许可名单内一个指定联系人的私信。名单外、身份歧义或群聊会拒绝。',
    parameters:{type:'object',properties:{recipientId:{type:'string',minLength:1,maxLength:500,description:'由douyin_chat_contacts返回的精确本机联系人ID。'}},required:['recipientId'],additionalProperties:false},
  },
  {
    name:'douyin_chat_observe',description:'读取许可名单内指定表情或分享卡片的实际画面；分享视频只在允许的刷视频时间内采样，不能把封面当成看完整条作品。',
    parameters:{type:'object',properties:{recipientId:{type:'string',minLength:1,maxLength:500},messageId:{type:'string',minLength:1,maxLength:80}},required:['recipientId','messageId'],additionalProperties:false},
  },
  {name:'douyin_video_limits_status',description:'读取自定义刷视频时间段、单轮时长及剩余时间。开始新一轮只能由用户在控制台或CLI操作。单轮上限 0 表示不限时。',parameters:empty()},
  {name:'douyin_media_status',description:'读取可选音频能力的开关、后端及依赖状态；默认关闭，不返回任何密钥。',parameters:empty()},
  {name:'douyin_listen',description:'在音频开关开启且刷视频时间允许时，录取当前抖音视频最多10秒实际音轨并转写。不会录麦克风或其他程序声音。',parameters:{type:'object',properties:{seconds:{type:'number',minimum:1,maximum:10,description:'录取秒数，默认8，范围1至10。'}},additionalProperties:false}},
  {name:'douyin_forward_video',description:'为用户明确选择的好友转发当前作品或公开作品链接。实际发送由本机转发按钮的可信授权入口执行，自动回复和普通视频模型不能发起转发。',parameters:{type:'object',properties:{recipientId:{type:'string',minLength:1,maxLength:500},url:{type:'string',maxLength:1000}},required:['recipientId'],additionalProperties:false}},
  {name:'douyin_persona_status',description:'读取软件与插件共用的最新大肥鱼人格卡、自己的兴趣和有来源的观看记录。人格与记忆不授予额外工具权限。',parameters:empty()},
  {name:'douyin_interest_record',description:'根据真实观看进度、持续停留、跳过和已确认互动更新大肥鱼自己的兴趣。画面主题仅为提案，没有行为依据保持待观察；必须使用宿主证据ID，不得把用户偏好、私信或QQ内容写成自己的兴趣。',parameters:{type:'object',properties:{evidenceId:{type:'string',maxLength:90},topic:{type:'string',maxLength:80},signal:{type:'string',enum:['like','dislike','neutral']},reflection:{type:'string',maxLength:600}},required:['evidenceId','topic','signal','reflection'],additionalProperties:false}},
  {name:'douyin_watch_status',description:'读取两入口共用的自主观看状态、当前有限轮次与模型请求预算。不会开始观看。',parameters:empty()},
  {name:'douyin_watch_start',description:'仅在主人明确说去看抖音时调用；自动开始一轮并打开专用浏览器，单轮不限时（仍受每日 400 次模型请求兜底），主人说停才停。调用前核验当前会话主人原话，核验不过会失败。',parameters:empty()},
  {name:'douyin_watch_stop',description:'按用户要求停止自主观看并暂停视频，不结束或重启其他服务。',parameters:empty()},
  {name:'douyin_spark_status',description:'只读自动续火花问候的许可、时段、每日预算、已有互动与待核对收据。消息送达不代表平台火花已增加。',parameters:empty()},
  {name:'douyin_spark_start',description:'仅在用户已保存续火花总许可并明确要求启动时，开始有限时段内的人格问候调度。沿用两位许可好友，每好友每天最多一次；已有当天互动跳过，不能修改许可、时段或次数。',parameters:empty()},
  {name:'douyin_spark_stop',description:'按用户要求停止自动续火花问候，取消尚未发出的问候，保留发送核对记录，不停止视频或自动回复。',parameters:empty()},
  {name:'douyin_report_status',description:'只读共享视频日报目录与已有报告摘要，不开始观看或调用模型。',parameters:empty()},
  {name:'douyin_report_generate',description:'按已留存的实际视频观察与行为证据生成今日Markdown日报，不增加浏览或模型请求，不读取人格正文、私信或QQ。',parameters:empty()},
  // 2026-11-28 群聊：读取永远只读；启动/停止必须显式 explicit:true，默认关闭（策略 enabled 不为 true 时 start 直接报错）。
  {name:'douyin_group_list',description:'只读会话列表里的抖音群（不打开、不读正文），标出哪些已在群聊白名单里。群聊回复默认关闭。',parameters:empty()},
  {name:'douyin_group_read',description:'只读白名单内一个指定群最近 N 条消息，含发送者昵称 senderName 与方向；不发送任何消息。',parameters:{type:'object',properties:{groupId:{type:'string',minLength:1,maxLength:500,description:'由douyin_group_list返回的精确群ID。'},limit:{type:'integer',minimum:1,maximum:50,description:'读取条数，默认15，最多50。'}},required:['groupId'],additionalProperties:false}},
  {name:'douyin_group_status',description:'只读群聊触发式回复的开关、每群今日 @/主动回复计数、最近二十条账本与最近错误。不启动轮询。',parameters:empty()},
  {name:'douyin_group_start',description:'显式启动群聊触发式回复轮询（默认关闭）。必须传 explicit:true；群聊策略未启用（enabled 不为 true）时直接报错。只回复白名单群里被 @ 或命中关键词的新消息。',parameters:{type:'object',properties:{explicit:{type:'boolean',description:'必须为 true，表示用户已明确要求启动。'}},required:['explicit'],additionalProperties:false}},
  {name:'douyin_group_stop',description:'停止正在运行的群聊触发式回复轮询并保留账本。必须传 explicit:true。',parameters:{type:'object',properties:{explicit:{type:'boolean',description:'必须为 true，表示用户已明确要求停止。'}},required:['explicit'],additionalProperties:false}},
  // 2026-11-28 三个写动作（分享作品 / 发评论 / 群里发言）：默认全部 dryRun，只做到「定位/写入/打开」就停；
  // 真发要同时满足：explicit:true + state/<kind>-policy.json 的 enabled:true + 目标在白名单 + 当日额度未满 + 该目标连续失败 <2。
  {name:'douyin_share_video',description:'把作品通过抖音分享面板转给白名单里的群或好友。默认 dryRun 只定位到目标行并截图，不点「分享」；真发需 explicit:true 且 state/share-policy.json 已启用、目标在 allow 名单。',parameters:{type:'object',properties:{videoUrl:{type:'string',maxLength:300,description:'可选：https://www.douyin.com/video/作品ID；不给则用 awemeId 或当前在播作品。'},awemeId:{type:'string',maxLength:32,description:'可选：纯数字作品ID。'},target:{type:'string',minLength:1,maxLength:120,description:'分享面板里的群名或昵称，必须在 share-policy.json 的 allow 名单里。'},note:{type:'string',maxLength:200,description:'可选备注；网页分享面板只转发作品卡片，不会附带文字。'},dryRun:{type:'boolean',description:'默认 true：停在点击前。'},explicit:{type:'boolean',description:'真发必须显式传 true。'}},required:['target'],additionalProperties:false}},
  {name:'douyin_comment',description:'给指定作品发一条本人评论（可选 @）。默认 dryRun：找到输入框并写入正文、截图后停手，不回车不发送；真发需 explicit:true 且 state/comment-policy.json 已启用。',parameters:{type:'object',properties:{videoUrl:{type:'string',maxLength:300,description:'可选：https://www.douyin.com/video/作品ID；不给则用 awemeId 或当前在播作品。'},awemeId:{type:'string',maxLength:32,description:'可选：纯数字作品ID。'},text:{type:'string',minLength:1,maxLength:500,description:'评论正文，1 到 500 字。'},mention:{type:'string',maxLength:60,description:'可选：要 @ 的昵称，必须在 comment-policy.json 的 mentionAllow 里，且在界面上点选（直接写文字平台会剥掉身份）。'},dryRun:{type:'boolean',description:'默认 true：不回车、不点发送。'},explicit:{type:'boolean',description:'真发必须显式传 true。'}},required:['text'],additionalProperties:false}},
  {name:'douyin_group_say',description:'在指定抖音群里以本人身份发一条消息。默认 dryRun 只打开群并核对标题，不写入不发送；真发需 explicit:true 且 state/group-say-policy.json 里该群在 allow 名单。',parameters:{type:'object',properties:{group:{type:'string',minLength:1,maxLength:120,description:'群名，须与群标题一致（工具会回读核对后归一化比对）。'},text:{type:'string',minLength:1,maxLength:500,description:'要发的正文，1 到 500 字。'},dryRun:{type:'boolean',description:'默认 true：只打开群核对标题。'},explicit:{type:'boolean',description:'真发必须显式传 true。'}},required:['group','text'],additionalProperties:false}},
];

// 注册前和执行前均使用同一份定义；只接受目录中声明的简单参数。
export function validateToolArguments(definition, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('工具参数必须是 JSON 对象。');
  const schema = definition.parameters;
  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(args, key)) throw new TypeError(`缺少参数：${key}`);
  }
  for (const [key, value] of Object.entries(args)) {
    const field = schema.properties[key];
    if (!field) throw new TypeError(`不支持的参数：${key}`);
    if (field.type === 'integer' ? !Number.isSafeInteger(value) : typeof value !== field.type) throw new TypeError(`参数 ${key} 类型错误。`);
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError(`参数 ${key} 必须是有限数值。`);
    if (typeof value === 'string' && field.maxLength !== undefined && [...value].length > field.maxLength) throw new RangeError(`参数 ${key} 最多 ${field.maxLength} 字。`);
  }
  for (const key of ['query', 'content','recipientId','messageId','groupId']) {
    if (schema.required?.includes(key) && args[key].trim().length === 0) throw new TypeError(`参数 ${key} 不能为空。`);
  }
  if (args.seconds !== undefined && (args.seconds < 1 || args.seconds > 10)) throw new RangeError('观察时间须在 1 到 10 秒之间。');
  if (args.limit !== undefined && definition.name !== 'douyin_group_read' && (args.limit < 1 || args.limit > 20)) throw new RangeError('返回条数须在 1 到 20 之间。');
  if (definition.name === 'douyin_interest_record' && (!args.evidenceId.trim() || !args.topic.trim() || !args.reflection.trim() || !['like','dislike','neutral'].includes(args.signal))) throw new TypeError('兴趣更新需要真实证据、主题、有效倾向与简短理由。');
  if(definition.name==='douyin_chat_observe' && !/^msg:[a-f0-9]{64}$/.test(args.messageId)) throw new TypeError('需要已读取的精确消息ID。');
  if(definition.name==='douyin_forward_video' && args.url!==undefined && !/^https:\/\/(?:www\.)?douyin\.com\/video\/\d+\/?(?:\?[^#]*)?(?:#.*)?$/.test(args.url)) throw new TypeError('转发链接必须是抖音公开video链接。');
  if (definition.name === 'douyin_group_read' && args.limit !== undefined && (args.limit < 1 || args.limit > 50)) throw new RangeError('群消息读取条数须在 1 到 50 之间。');
  if ((definition.name === 'douyin_group_start' || definition.name === 'douyin_group_stop') && args.explicit !== true) throw new TypeError('群聊回复的启动/停止必须显式传 explicit:true。');
  if (definition.name === 'douyin_open_video') {
    if (args.index === undefined && args.url === undefined) throw new TypeError('打开作品需要 index 或 url。');
    if (args.index !== undefined && args.index < 0) throw new RangeError('搜索结果 index 不能为负数。');
    if (args.url !== undefined && !/^https:\/\/(?:www\.)?douyin\.com\/video\/\d+\/?(?:\?[^#]*)?(?:#.*)?$/.test(args.url)) throw new TypeError('作品链接必须是抖音公开 video 链接。');
  }
  if (['douyin_share_video', 'douyin_comment', 'douyin_group_say'].includes(definition.name)) {
    // 写动作的显式闸门：dryRun 缺省 true，所以 explicit 只能缺省或 true；显式 false 直接拒绝。
    if (args.explicit !== undefined && args.explicit !== true) throw new TypeError('真发必须显式传 explicit:true；不传即 dryRun。');
    for (const key of ['videoUrl', 'url']) {
      if (args[key] !== undefined && !/^https:\/\/(?:www\.)?douyin\.com\/video\/\d+\/?(?:\?[^#]*)?(?:#.*)?$/.test(args[key])) throw new TypeError('作品链接必须是抖音公开 video 链接。');
    }
    if (args.awemeId !== undefined && !/^\d{1,32}$/.test(args.awemeId)) throw new TypeError('awemeId 必须是纯数字作品ID。');
    if (args.videoUrl !== undefined && args.awemeId !== undefined) throw new TypeError('videoUrl 与 awemeId 只能给一个。');
    for (const key of ['target', 'group', 'text', 'mention']) {
      if (typeof args[key] === 'string' && args[key].trim().length === 0) throw new TypeError(`参数 ${key} 不能为空。`);
    }
  }
  return args;
}

export default TOOL_DEFINITIONS;
