'use strict';

/**
 * 將簡體中文常用的彎引號轉換為台灣繁體慣用的直角引號：
 *   “...” → 「...」
 *   ‘...’ → 『...』
 *
 * 特別保護英文縮寫撇號（如 don’t、it’s、teachers’），避免將英文撇號誤轉為「』」。
 *
 * @param {string} text
 * @returns {string}
 */
function convertQuotesToTaiwan(text) {
  if (!text || typeof text !== 'string') {
    return text || '';
  }

  // 快速判斷：如果沒有任何彎引號，直接回傳原字串
  if (!/[\u201C\u201D\u2018\u2019]/.test(text)) {
    return text;
  }

  // 1. 雙彎引號直接對應為台灣直角引號
  let result = text
    .replace(/\u201C/g, '「')
    .replace(/\u201D/g, '」');

  // 2. 處理單彎引號（需避開英文縮寫撇號與純英文單引號）
  if (/[\u2018\u2019]/.test(result)) {
    // 暫時保護英文單字間的撇號（如 don’t, rock’n’roll）與英文複數所有格（如 teachers’ ）
    const placeholders = [];
    const protect = (match) => {
      const token = `\uE010Q${placeholders.length}\uE011`;
      placeholders.push(match);
      return token;
    };

    // 英文單字中間的 ’ （例如 it’s, don’t, O’Brien, ’90s）
    result = result.replace(/[A-Za-z]\u2019[A-Za-z]/g, protect);
    result = result.replace(/(?<![\u4e00-\u9fff])\u2019\d{2}s\b/g, protect);
    // 英文複數 s 後面的所有格撇號（例如 teachers’ room），前提是前後不是中文字
    result = result.replace(/[A-Za-z]s\u2019(?=\s|$|[.,!?;:)\]])/g, protect);

    // 轉換剩餘的中文單彎引號
    result = result
      .replace(/\u2018/g, '『')
      .replace(/\u2019/g, '』');

    // 還原受保護的英文撇號
    if (placeholders.length > 0) {
      result = result.replace(/\uE010Q(\d+)\uE011/g, (_m, idx) => placeholders[Number(idx)]);
    }
  }

  return result;
}

module.exports = {
  convertQuotesToTaiwan,
};
