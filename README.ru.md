# TouchBar Layers

[English](README.md) · Русский

**Лимиты ChatGPT Codex и Claude прямо на Touch Bar вашего MacBook.** Сколько осталось и когда сбросится видно одним взглядом. По Fn ещё несколько полезных слоёв: статус, приложения, штатные кнопки. macOS 15, Apple Silicon.

| Кнопка Fn | Что на Touch Bar |
|---|---|
| 🤖 AI | остаток лимитов Codex и Claude: проценты, полоска, время до сброса, цвет |
| 📊 Status | курсы на ваш выбор (по умолчанию BTC и EUR/USD) · VPN, свободное место на диске, батарея (только от батареи) · температура, погода, время |
| ⚙️ System Controls | штатная полоса macOS: яркость, звук, музыка |
| 📱 Native | штатные кнопки текущего приложения |
| 📅 Apps | значки приложений, нажатие открывает приложение |


![TouchBar Layers на MacBook Pro: лимиты Codex и Claude на Touch Bar](docs/screens/touchbar-photo-wide.jpg)

## Установка

Нужны: Node.js 18+ (с nodejs.org, Homebrew или любой в `PATH`; либо путь в `TBL_NODE`) и Command Line Tools (`xcode-select --install`).

Готовая сборка из последнего релиза, без компиляции:

```bash
cd ~/Downloads
curl -fLO https://github.com/Genesius001/touchbar-layers/releases/latest/download/touchbar-layers.zip
unzip -oq touchbar-layers.zip && cd touchbar-layers && ./scripts/install.sh
```

Приложение подписано ad‑hoc, но не заверено Apple: если скачать архив браузером, macOS может не дать его запустить, поэтому скачивайте командой выше. Из исходников: `git clone https://github.com/Genesius001/touchbar-layers.git && cd touchbar-layers && ./scripts/install.sh`.

Повторный запуск обновляет программу и не трогает вашу раскладку `profiles.json` и настройки (`--reset-profiles` вернёт стандартную раскладку). Если появились новые кнопки Fn, их один раз включают вручную:
Системные настройки → Основные → Объекты входа и расширения → Расширения → Быстрые действия → Touch Bar.

Для лимитов Claude один раз выполните в Терминале `cd ~/Library/Application\ Support/touchbar-layers/probe && ~/.local/bin/claude`, войдите в подписку, если попросит, ответьте «Yes, I trust this folder» (это пустая служебная папка для проверок) и наберите `/exit`. Сама программа на этот вопрос не отвечает. Лимиты приходят только для подписок Claude Pro и Max. Каждая проверка — настоящий короткий запрос, около 144 в сутки, это малая часть лимита.

Погода: при автоопределении места координаты, округлённые до 0,1° (около 11 км), отправляются в Open‑Meteo. Если выключить `location.auto`, отправляются координаты города из `settings.json`. Чтобы не отправлять ничего, уберите плитки погоды из слоя Status.

## Настройка слоёв

Свои копии лежат в `~/Library/Application Support/touchbar-layers/`, обновления их не затирают. В `profiles.json` курсы задаются плитками `value`: `"source": "crypto:ETH"` (цена монеты в долларах), `"source": "fx:EUR/USD"` (любая пара валют). Приложения, которых нет на Маке, пропускаются. После правки переключите слой через Fn. Подробнее с примерами в английском README.

Если вы ходите к моделям через [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI), плитка `cliproxy` показывает расход токенов и примерную стоимость: всего или по аккаунтам, моделям, провайдерам и клиентским ключам, за период (`5h`, `today`, `7d` и др.). Нужны ключ управления в файле `cliproxy.key` (права `600`) и включённая статистика `usage-statistics-enabled` в прокси. Цены задаются в `settings.json` (USD за миллион токенов), встроенных цен нет. Настройка — в разделе «CLIProxyAPI usage and cost» английского README.

## Полный откат

```bash
./scripts/uninstall.sh --dry-run   # показать, что будет сделано
./scripts/uninstall.sh             # удалить
```

Откат возвращает исходные настройки Touch Bar и Fn, удаляет кнопки Fn, фоновые процессы, приложение, настройки, кэш, журналы,
строку состояния Claude Code и команду `claude`. Не трогает Node.js, вход в Claude Code и разрешение на геолокацию
(его можно снять в Системных настройках → Конфиденциальность и безопасность → Службы геолокации).

## Как это устроено

- `TouchBarLayers.app` (Swift) рисует раскладки через закрытый API Touch Bar и переключает штатные режимы.
- `ai-quota.mjs` (Node) раз в 5 минут собирает Codex (через `codex app-server`), курсы и погоду. Пишет кэш в `~/Library/Caches/touchbar-layers`.
- Claude: раз в 10 минут `scripts/claude-probe.py` задаёт Claude Code вопрос в одну букву моделью haiku, строка состояния
  (`scripts/claude-statusline.mjs`) сохраняет только проценты и время сброса. Связку ключей и токены программа не трогает.
- Настройки: `~/Library/Application Support/touchbar-layers/` (`profiles.json`, `settings.json`).
- Тесты: `~/.local/node/bin/node --test test/*.test.mjs`.
