# ContextKM Agent Bridge

[English](../README.md) · [简体中文](README.zh-CN.md) · [한국어](README.ko.md) · [Türkçe](README.tr.md) · **Azərbaycanca**

![Üz qabığı: süni intellektə bütün kompüteri yox, bir qovluq verin](images/social.png)

**Brauzerdəki ChatGPT və Gemini kompüterinizdə yalnız sizin seçdiyiniz qovluqlarla işləsin.**

Qovluq seçin, süni intellektin orada nə edə biləcəyini işarələyin və qoşulma kodunu daxil edin. Port açmaq, fayl yükləmək və ya API açarı lazım deyil. İşarələmədiyiniz hər şey bağlı qalır.

> Beta versiya. Hələlik yalnız Windows üçün. MIT lisenziyası. Hazırlayan: [Codreo Technologies](https://codreo.tech).

## Kod yazan agentinizin limiti bitdi? Brauzerdən davam edin

Claude Code, Codex, Cursor kimi alətlər istifadə limitinə çatanda dayanır. Brauzerdə ChatGPT və ya Gemini də işlədirsinizsə, onu həmin layihə qovluğuna qoşub oradan davam edə bilərsiniz.

| Necə istifadə etmək | İcazə | Nümunə |
| --- | --- | --- |
| **İkinci göz** | *View* + *Create* | "`api` qovluğunu təhlükəsizlik problemləri və xətalar üçün yoxla. Tapdıqlarını fayl adı və sətir nömrəsi ilə `audit-1.md` kimi yadda saxla." |
| **Gözləyərkən plan** | *View* + *Create* | "Layihəni oxu və şifrə bərpası üçün addım-addım planı `plan-reset.md` faylına yaz." |
| **Əvəzedici proqramçı** (yalnız ChatGPT) | *View* + *Edit* | "`audit-1.md` faylındakı 1-ci və 3-cü problemləri düzəlt." |

*View* + *Create* ilə süni intellekt kodunuzu dəyişə bilmir, yalnız yeni qeydlər əlavə edir. Limitiniz yenilənəndə hesabatı oxuyun və agentinizə deyin: "`audit-1.md` faylındakı hər tapıntını yoxla, həqiqi olanları düzəlt." Hesabatda səhv də ola bilər, ona təklif kimi baxın.

- Yalnız *View* + *Create* ilə hesabat saxlamaq Gemini-də işləyir. ChatGPT-yə hələlik *Edit* lazımdır; yalnız *View* varsa, hesabatı söhbətdə istəyin.
- *Edit* icazəsi verməzdən əvvəl Git-də commit edin və iki agentin eyni faylları eyni vaxtda dəyişməsinə imkan verməyin.
- ChatGPT və Gemini-nin də öz limitləri var. Bu tətbiq heç bir limiti artırmır və ondan yan keçmir; sadəcə artıq sizdə olan plandan istifadə etməyə imkan verir.

## Hər qovluğun icazəsi ayrıdır

| Səviyyə | Süni intellekt həmin qovluqda nə edə bilər |
| --- | --- |
| *(heç biri)* | Qovluq görünmür. Standart vəziyyət budur. |
| **View (baxış)** | Faylları siyahılayır, oxuyur və axtarır |
| **Create (yaratma)** | Əlavə olaraq yeni `.md` / `.txt` faylları yaradır. Mövcud fayllar heç vaxt dəyişmir. |
| **Edit (redaktə)** | Əlavə olaraq faylları dəyişir |
| **Delete (silmə)** | Shell əmrlərinə və Codex tapşırıqlarına fayl silməyə icazə verir |
| **Shell (əmr sətri)** | Əlavə olaraq əmrlər icra edir. **Əmrlər sizin tam Windows səlahiyyətinizlə işləyir və qovluqdan kənara da çıxa bilər.** |

Gemini ən çoxu *View* və *Create* istifadə edə bilər. ChatGPT-yə fayl saxlamaq üçün hələlik *Edit* lazımdır; təkcə *Create* kifayət etmir. Məxfi məlumata oxşayan fayllar (`.env`, şəxsi açarlar və s.) fayl alətləri tərəfindən rədd edilir.

![](images/panel-folders.png)

## Başlamaq

1. **Tətbiqi götürün.** [Releases](../../../releases) səhifəsindən zip faylını endirin, açın və `codexbridge.exe` faylını işə salın. Hələ kod imzası olmadığı üçün Windows SmartScreen xəbərdarlıq edəcək; istəsəniz, özünüz yığa bilərsiniz.
2. **Qovluq seçin.** İdarə panelində **Folders → + Add folder** ilə qovluğu seçib icazələri işarələyin.
3. **Süni intellekti qoşun.** Bu ünvanı fərdi tətbiq və ya konnektor kimi əlavə edin:

   ```text
   https://agent.contextkm.com/mcp
   ```

   - Gemini: <https://gemini.google.com/devmode>
   - ChatGPT: tətbiq/konnektor ayarlarında developer mode-u açın və fərdi konnektor əlavə edin (planınızdan asılıdır).
4. **Qoşulma kodu.** Overview bölməsində **Create pairing code** düyməsini basın və açılan səhifəyə kodu yazın.

İstifadə zamanı konsol pəncərəsini açıq saxlayın.

## Etibar etməzdən əvvəl

- **Ötürücü server (relay) içindən keçənləri görə bilir.** Süni intellektin oxuduğu fayllar OpenAI və ya Google-a gedərkən oxuna bilən şəkildə bu serverdən keçir. Faylların məzmunu saxlanmır, amma serveri idarə edənə etibar etməlisiniz. Bu sizə uyğun deyilsə, [öz serverinizi qurun](self-hosting.md) (ingiliscə).
- **Süni intellekt oxuduğu mətnlə aldadıla bilər.** Kiçik qovluqlar paylaşın, *View* və ya *Create* seçin və ehtiyat nüsxə saxlayın.
- **Qoşulma kodunu heç kimə verməyin** və başqasının göndərdiyi kodu daxil etməyin.
- Açıq server pulsuz betadır, fasiləsiz işləməsinə zəmanət verilmir.

---

Bu, qısa Azərbaycan versiyasıdır. Tam və ən yeni məlumat üçün [ingiliscə versiyaya](../README.md) baxın. Tərcümədə səhv görsəniz, issue açın.
