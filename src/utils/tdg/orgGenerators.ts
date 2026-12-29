/**
 * 地址 / 大学 / 专业 / 公司生成器（纯随机，无外部依赖）。
 *
 * 取值均为测试用途的通用名称或虚构组合；地址由省市区 + 通用道路 + 门牌号拼装，
 * 公司名由「城市 + 字号 + 行业 + 组织形式」拼装，避免固定指向某一家真实企业。
 */

const randInt = (min: number, max: number): number => Math.floor(Math.random() * (max - min + 1)) + min;
const pick = <T,>(list: readonly T[]): T => list[randInt(0, list.length - 1)];

const REGIONS: ReadonlyArray<{ province: string; city: string; districts: readonly string[] }> = [
  { province: '北京市', city: '', districts: ['朝阳区', '海淀区', '东城区', '西城区', '丰台区', '通州区', '昌平区'] },
  { province: '上海市', city: '', districts: ['浦东新区', '徐汇区', '静安区', '黄浦区', '闵行区', '杨浦区', '长宁区'] },
  { province: '天津市', city: '', districts: ['和平区', '河西区', '南开区', '滨海新区', '武清区'] },
  { province: '重庆市', city: '', districts: ['渝北区', '江北区', '南岸区', '沙坪坝区', '九龙坡区'] },
  { province: '广东省', city: '广州市', districts: ['天河区', '越秀区', '海珠区', '白云区', '番禺区', '黄埔区'] },
  { province: '广东省', city: '深圳市', districts: ['南山区', '福田区', '罗湖区', '宝安区', '龙岗区', '龙华区'] },
  { province: '浙江省', city: '杭州市', districts: ['西湖区', '滨江区', '余杭区', '拱墅区', '上城区', '萧山区'] },
  { province: '浙江省', city: '宁波市', districts: ['鄞州区', '海曙区', '江北区', '北仑区'] },
  { province: '江苏省', city: '南京市', districts: ['鼓楼区', '玄武区', '建邺区', '江宁区', '秦淮区', '雨花台区'] },
  { province: '江苏省', city: '苏州市', districts: ['姑苏区', '工业园区', '高新区', '吴中区', '相城区'] },
  { province: '四川省', city: '成都市', districts: ['武侯区', '锦江区', '高新区', '成华区', '双流区', '青羊区'] },
  { province: '湖北省', city: '武汉市', districts: ['洪山区', '武昌区', '江汉区', '东湖高新区', '汉阳区'] },
  { province: '陕西省', city: '西安市', districts: ['雁塔区', '碑林区', '高新区', '未央区', '莲湖区'] },
  { province: '山东省', city: '青岛市', districts: ['市南区', '崂山区', '黄岛区', '城阳区', '市北区'] },
  { province: '福建省', city: '厦门市', districts: ['思明区', '湖里区', '集美区', '海沧区'] },
  { province: '湖南省', city: '长沙市', districts: ['岳麓区', '芙蓉区', '天心区', '雨花区', '开福区'] },
  { province: '河南省', city: '郑州市', districts: ['金水区', '中原区', '二七区', '管城区', '郑东新区'] },
  { province: '辽宁省', city: '沈阳市', districts: ['和平区', '沈河区', '浑南区', '铁西区'] },
];

const ROADS = [
  '人民路', '建设路', '解放路', '中山路', '文化路', '科技路', '创业大道', '滨江路',
  '学府路', '和平路', '长江路', '黄河路', '迎宾大道', '软件大道', '信息路', '创新路',
  '花园路', '新华路', '青年路', '光明路', '世纪大道', '高新路', '金融街', '会展路',
];

const UNIVERSITIES = [
  '清华大学', '北京大学', '复旦大学', '上海交通大学', '浙江大学', '南京大学', '中国科学技术大学',
  '武汉大学', '华中科技大学', '中山大学', '四川大学', '西安交通大学', '哈尔滨工业大学', '同济大学',
  '北京航空航天大学', '北京理工大学', '南开大学', '天津大学', '东南大学', '厦门大学', '山东大学',
  '吉林大学', '大连理工大学', '重庆大学', '电子科技大学', '华南理工大学', '湖南大学', '中南大学',
  '兰州大学', '西北工业大学', '东北大学', '郑州大学', '苏州大学', '上海大学', '西南大学',
  '南京航空航天大学', '南京理工大学', '北京邮电大学', '武汉理工大学', '合肥工业大学',
];

const MAJORS = [
  '计算机科学与技术', '软件工程', '人工智能', '数据科学与大数据技术', '网络工程', '信息安全',
  '物联网工程', '电子信息工程', '通信工程', '微电子科学与工程', '自动化', '电气工程及其自动化',
  '机械设计制造及其自动化', '车辆工程', '土木工程', '建筑学', '材料科学与工程', '化学工程与工艺',
  '环境工程', '生物医学工程', '数学与应用数学', '统计学', '应用物理学', '化学', '生物科学',
  '会计学', '财务管理', '金融学', '经济学', '国际经济与贸易', '工商管理', '市场营销',
  '人力资源管理', '物流管理', '电子商务', '法学', '汉语言文学', '英语', '日语', '新闻学',
  '广告学', '临床医学', '护理学', '药学', '教育学', '心理学', '行政管理', '社会学',
];

const COMPANY_CITIES = ['北京', '上海', '深圳', '广州', '杭州', '南京', '苏州', '成都', '武汉', '西安', '厦门', '青岛', '长沙', '重庆', '天津', '合肥', '郑州', '宁波'];
const COMPANY_BRANDS = ['云启', '智联', '星辰', '远景', '中科', '华信', '博远', '恒通', '瑞达', '鑫源', '联创', '天成', '海纳', '嘉禾', '光速', '数维', '乾元', '未来', '汇通', '安泰', '启明', '方舟', '青禾', '朗月'];
const COMPANY_INDUSTRIES = ['科技', '信息技术', '网络科技', '数据服务', '电子商务', '软件', '智能科技', '企业管理', '文化传媒', '供应链管理', '新能源', '生物医药', '教育科技', '智能制造'];
const COMPANY_SUFFIXES = ['有限公司', '有限公司', '有限公司', '股份有限公司', '有限责任公司'];

/** 生成一条中文地址：省市区 + 道路 + 门牌号，部分带楼栋/单元/房号 */
export function generateAddress(): string {
  const region = pick(REGIONS);
  const district = pick(region.districts);
  const road = pick(ROADS);
  const number = randInt(1, 399);
  const base = `${region.province}${region.city}${district}${road}${number}号`;
  if (Math.random() < 0.45) {
    const building = randInt(1, 18);
    const unit = randInt(1, 4);
    const room = randInt(101, 2508);
    return `${base}${building}栋${unit}单元${room}室`;
  }
  return base;
}

/** 生成一条常用高校名称 */
export function generateUniversity(): string {
  return pick(UNIVERSITIES);
}

/** 生成一条常见专业名称 */
export function generateMajor(): string {
  return pick(MAJORS);
}

/** 生成一条虚构公司名称：城市 + 字号 + 行业 + 组织形式 */
export function generateCompany(): string {
  return `${pick(COMPANY_CITIES)}${pick(COMPANY_BRANDS)}${pick(COMPANY_INDUSTRIES)}${pick(COMPANY_SUFFIXES)}`;
}

export function generateAddresses(count: number): string[] {
  return Array.from({ length: Math.max(0, count) }, () => generateAddress());
}

export function generateUniversities(count: number): string[] {
  return Array.from({ length: Math.max(0, count) }, () => generateUniversity());
}

export function generateMajors(count: number): string[] {
  return Array.from({ length: Math.max(0, count) }, () => generateMajor());
}

export function generateCompanies(count: number): string[] {
  return Array.from({ length: Math.max(0, count) }, () => generateCompany());
}
