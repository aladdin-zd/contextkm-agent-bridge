# ContextKM Agent Bridge

[English](../README.md) · [简体中文](README.zh-CN.md) · [한국어](README.ko.md) · **Türkçe** · [Azərbaycanca](README.az.md)

![Kapak: Yapay zekâya bir klasör verin, bilgisayarınızı değil](images/social.png)

**Tarayıcıdaki ChatGPT ve Gemini, bilgisayarınızda yalnızca sizin seçtiğiniz klasörlerle çalışsın.**

Bir klasör seçin, yapay zekânın orada neler yapabileceğini işaretleyin ve eşleştirme kodunu girin. Port yönlendirme, dosya yükleme veya API anahtarı gerekmez. İşaretlemediğiniz her şey kapalı kalır.

> Beta sürüm. Şimdilik yalnızca Windows. MIT lisanslı. Geliştiren: [Codreo Technologies](https://codreo.tech).

## Kodlama aracınızın limiti mi doldu? Tarayıcıdan devam edin

Claude Code, Codex, Cursor gibi araçlar kullanım limitine ulaşınca durur. Tarayıcıda ChatGPT veya Gemini de kullanıyorsanız, onu aynı proje klasörüne bağlayıp oradan devam edebilirsiniz.

| Kullanım | İzin | Örnek |
| --- | --- | --- |
| **İkinci bir göz** | *View* + *Create* | "`api` klasörünü güvenlik sorunları ve hatalar için incele. Bulduklarını dosya adı ve satır numarasıyla `audit-1.md` olarak kaydet." |
| **Beklerken plan** | *View* + *Create* | "Projeyi oku ve şifre sıfırlama özelliği için adım adım planı `plan-reset.md` dosyasına yaz." |
| **Yedek kodlayıcı** (yalnızca ChatGPT) | *View* + *Edit* | "`audit-1.md` içindeki 1 ve 3 numaralı sorunları düzelt." |

*View* + *Create* ile yapay zekâ kodunuzu değiştiremez, yalnızca yeni not ekleyebilir. Limitiniz yenilenince raporu okuyun ve kodlama aracınıza şunu söyleyin: "`audit-1.md` içindeki her bulguyu kontrol et, gerçek olanları düzelt." Rapor hatalı da olabilir; öneri olarak değerlendirin.

- Yalnızca *View* + *Create* ile rapor kaydetmek Gemini'de çalışır. ChatGPT'de şimdilik *Edit* gerekir; yalnızca *View* varsa raporu sohbette isteyin.
- *Edit* izni vermeden önce Git'e commit edin ve iki aracın aynı dosyaları aynı anda değiştirmesine izin vermeyin.
- ChatGPT ve Gemini'nin de kendi limitleri vardır. Bu uygulama hiçbir limiti yükseltmez veya aşmaz; zaten sahip olduğunuz planı kullanmanızı sağlar.

## Her klasörün izni ayrı

| Düzey | Yapay zekâ o klasörde ne yapabilir |
| --- | --- |
| *(hiçbiri)* | Klasör görünmez. Varsayılan durum budur. |
| **View (görüntüleme)** | Dosyaları listeler, okur ve arar |
| **Create (oluşturma)** | Ayrıca yeni `.md` / `.txt` dosyaları ekler. Var olan dosyalar asla değişmez. |
| **Edit (düzenleme)** | Ayrıca dosyaları değiştirir |
| **Delete (silme)** | Kabuk komutlarının ve Codex görevlerinin dosya silmesine izin verir |
| **Shell (kabuk)** | Ayrıca komut çalıştırır. **Komutlar tüm Windows yetkilerinizle çalışır ve klasörün dışına da erişebilir.** |

Gemini en fazla *View* ve *Create* kullanabilir. ChatGPT'nin dosya kaydetmesi için şimdilik *Edit* gerekir; tek başına *Create* yetmez. Gizli bilgi içeriyor gibi görünen dosyalar (`.env`, özel anahtarlar vb.) dosya araçları tarafından reddedilir.

![](images/panel-folders.png)

## Başlangıç

1. **Uygulamayı alın.** [Releases](../../../releases) sayfasından zip dosyasını indirin, açın ve `codexbridge.exe` dosyasını çalıştırın. Henüz kod imzası olmadığı için Windows SmartScreen uyarı verir; isterseniz kendiniz derleyebilirsiniz.
2. **Klasör seçin.** Kontrol panelinde **Folders → + Add folder** ile klasörü seçip izinleri işaretleyin.
3. **Yapay zekânızı bağlayın.** Şu adresi özel uygulama veya bağlayıcı olarak ekleyin:

   ```text
   https://agent.contextkm.com/mcp
   ```

   - Gemini: <https://gemini.google.com/devmode>
   - ChatGPT: uygulama/bağlayıcı ayarlarında geliştirici modunu açıp özel bağlayıcı ekleyin (planınıza bağlıdır).
4. **Eşleştirin.** Overview sekmesinde **Create pairing code** düğmesine basın ve açılan sayfaya kodu girin.

Kullanırken konsol penceresini açık tutun.

## Güvenmeden önce

- **Aktarma sunucusu (relay) içinden geçenleri görebilir.** Yapay zekânın okuduğu dosyalar, OpenAI veya Google’a giderken okunabilir hâlde bu sunucudan geçer. Dosya içerikleri saklanmaz, ancak sunucuyu işletene güvenmeniz gerekir. İstemiyorsanız [kendi sunucunuzu kurun](self-hosting.md) (İngilizce).
- **Yapay zekâ, okuduğu metinlerle kandırılabilir.** Dar kapsamlı klasörler paylaşın, *View* veya *Create* tercih edin ve yedek alın.
- **Eşleştirme kodunu kimseyle paylaşmayın** ve başkasının gönderdiği kodu girmeyin.
- Herkese açık sunucu ücretsiz bir betadır; kesintisiz çalışma garantisi yoktur.

---

Bu, kısa Türkçe sürümdür. Eksiksiz ve güncel bilgi için [İngilizce sürüme](../README.md) bakın. Çeviri hatası görürseniz issue açabilirsiniz.
