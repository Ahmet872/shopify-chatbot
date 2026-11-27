// GEÇİCİ İSKELET: gerçek sectors.js dosyan bulunamazsa kullan.
// Gerçek dosyan varsa bunu KULLANMA, onu push et.
// systemprompt.js bu modülden getSector(tenant) bekler ve { accent, block } ya da null döndürmesini bekler.
module.exports = {
  getSector: function (tenant) {
    return { accent: '#667eea', block: '' };
  }
};
