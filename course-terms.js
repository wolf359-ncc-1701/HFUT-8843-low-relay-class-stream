(function (global) {
  "use strict";

  // Each group ties a set of related terms to a topic. Higher weights mean
  // stronger course relevance, not a measured probability of recognition.
  const subjects = {
    "理论力学": {
      aliases: ["理论力学", "工程力学", "静力学", "运动学", "动力学"],
      groups: [
        [1, "理论力学", "受力分析", "刚体", "质点系", "约束反力", "力矩", "力偶"],
        [0.96, "动力学", "动量矩", "转动惯量", "达朗贝尔原理", "动能定理", "虚位移原理", "动能", "欧米伽"],
        [0.94, "运动学", "瞬心", "角速度", "角加速度", "牵连运动", "科氏加速度"],
        [0.9, "静力学", "平衡方程", "二力杆", "铰支座", "桁架", "摩擦锥"],
      ],
    },
    "概率统计": {
      aliases: ["概率论与数理统计", "概率统计", "概率论", "数理统计", "随机过程"],
      groups: [
        [1, "随机变量", "概率密度", "分布函数", "数学期望", "方差", "协方差"],
        [0.98, "条件概率", "全概率公式", "贝叶斯公式", "独立同分布", "中心极限定理"],
        [0.96, "概率分布", "正态分布", "泊松分布", "二项分布", "卡方分布", "联合分布"],
        [0.93, "参数估计", "极大似然估计", "无偏估计", "置信区间", "假设检验", "显著性水平"],
      ],
    },
    "电工电子": {
      aliases: ["电工与电子技术", "电工电子", "电工技术", "电工学", "电工基础", "电路基础", "电路原理", "电路分析", "电路理论"],
      groups: [
        [1, "电路", "基尔霍夫定律", "戴维南定理", "叠加定理", "节点电压", "回路电流"],
        [0.96, "交流电", "相量", "阻抗", "感抗", "容抗", "功率因数", "三相电路"],
        [0.94, "电子技术", "二极管", "三极管", "运算放大器", "整流", "滤波", "稳压"],
        [0.91, "电机", "变压器", "异步电动机", "同步转速", "转差率", "电磁转矩"],
      ],
    },
    "模拟电子": {
      aliases: ["模拟电子线路", "模拟电子技术", "模拟电路", "模电", "电子线路"],
      groups: [
        [1, "放大电路", "静态工作点", "偏置电路", "小信号模型", "电压增益", "输入电阻"],
        [0.99, "晶体管", "三极管", "场效应管", "共射极", "集电极", "基极", "发射极"],
        [0.97, "运算放大器", "虚短", "虚断", "负反馈", "差分放大", "共模抑制比"],
        [0.92, "频率响应", "截止频率", "通频带", "波特图", "相位裕度", "增益带宽积"],
      ],
    },
    "高等数学": {
      aliases: ["高等数学", "微积分", "数学分析", "高数"],
      groups: [
        [1, "极限", "微积分", "无穷小", "连续性", "洛必达法则", "泰勒公式"],
        [0.98, "导数", "偏导数", "方向导数", "全微分", "梯度", "中值定理"],
        [0.96, "积分", "原函数", "定积分", "重积分", "曲线积分", "格林公式"],
        [0.94, "级数", "幂级数", "收敛域", "傅里叶级数", "常微分方程"],
      ],
    },
    "线性代数": {
      aliases: ["线性代数", "矩阵论"],
      groups: [
        [1, "行列式", "矩阵", "代数余子式", "初等变换", "逆矩阵", "伴随矩阵"],
        [0.98, "向量组", "线性无关", "线性相关", "极大无关组", "基础解系"],
        [0.97, "特征值", "特征向量", "相似对角化", "正交矩阵", "二次型"],
      ],
    },
    "学术英语": {
      aliases: ["通用学术英语", "大学英语", "学术英语", "英语听说"],
      groups: [
        [1, "academic writing", "abstract", "thesis statement", "paragraph", "evidence"],
        [0.96, "research", "methodology", "literature review", "citation", "references"],
        [0.94, "presentation", "argument", "outline", "conclusion", "summary"],
      ],
    },
  };

  function detect(title) {
    const name = String(title || "").replace(/\s+/g, "");
    let match = "";
    let longest = 0;
    for (const [subject, { aliases }] of Object.entries(subjects)) {
      for (const alias of aliases) {
        if (name.includes(alias) && alias.length > longest) {
          match = subject;
          longest = alias.length;
        }
      }
    }
    return match;
  }

  function hints(subject, context = "") {
    if (!Object.hasOwn(subjects, subject)) return [];
    const text = context.toLowerCase();
    const ranked = [];
    for (const [weight, ...terms] of subjects[subject].groups) {
      const matches = terms.filter(term => text.includes(term));
      const boost = Math.min(0.24, 0.12 * matches.length);
      for (const term of terms) {
        const score = weight + boost + (matches.includes(term) ? 0.12 : 0);
        ranked.push({ term, weight, score });
      }
    }
    return ranked.sort((a, b) => b.score - a.score).slice(0, 12);
  }

  global.CourseTerms = { subjects, detect, hints };
})(globalThis);
