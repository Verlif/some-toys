/**
 * 全局配置：尺寸、层数范围、生成参数。
 * 视图尺寸与生成算法共用同一份常量，避免Magic Number散落。
 */
export const Config = {
  map: {
    // 画布逻辑尺寸（SVG 内部坐标系）
    height: 620,
    paddingX: 72,
    top: 92,
    bottom: 516,
    // 每层固定横向间距：不随层数压缩，层数多时容器横向滚动
    columnWidth: 132,
    nodeRadius: 24,
    bossRadius: 28,
    // 层数约束
    minLayer: 5,
    maxLayer: 24,
    defaultLayer: 12,
    presets: [8, 12, 16],
    // 生成参数
    minBranchPerLayer: 2,
    maxBranchPerLayer: 4,
    branchChance: 0.55,
  },
  // 新建游戏默认配置：层数 + 每个模块（节点类型）的出现权重
  game: {
    defaultLayers: 12,
    // weight 为 0 表示该模块不参与生成；键对应 nodeTypes 注册表
    weights: {
      battle: 42,
      elite: 12,
      shop: 9,
      rest: 12,
      treasure: 10,
      event: 15,
      boss: 0,
    },
    weightMax: 100,
  },
};
