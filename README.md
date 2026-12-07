# Управление лампой Tuya из браузера

Панель для Windows, адаптера ASUS USB-BT400 и конкретной лампы Tuya. Для запуска понадобится её `local_key`, который вводится в панель и передаётся отдельно.

## Настройка WinUSB

1. Подключите ASUS и запустите Zadig из этой папки. Подтвердите запрос Windows на права администратора. [zadig-2.9.exe](zadig-2.9.exe)
2. Откройте **Options → List All Devices**. Выберите адаптер с **USB ID `0B05:17CB`**. Он может отображаться как `BCM20702A0` или `ASUS USB-BT400`.
3. Справа выберите **WinUSB** и нажмите **Replace Driver**. Если Zadig показывает **Install Driver**, используйте эту кнопку. Если слева уже указан WinUSB, установка не нужна.
4. Дождитесь сообщения об успешной установке.

Заменяйте драйвер только у устройства с указанным USB ID. После замены Windows перестанет использовать этот ASUS для обычного Bluetooth. [Инструкция Zadig](https://github.com/pbatard/libwdi/wiki/Zadig#basic-usage)

## Запуск панели

Откройте `index.html` в Chrome или Edge, нажмите **«Подключить ASUS»**, выберите адаптер и введите ключ.

## Zadig

В комплекте оригинальный `zadig-2.9.exe` от Akeo Consulting. Zadig распространяется по GPL 3.0 или более поздней версии, библиотека libwdi — по LGPL 3.0 или более поздней версии. [Исходники этой сборки](https://github.com/pbatard/libwdi/archive/refs/tags/v1.5.1.zip) · [Релиз](https://github.com/pbatard/libwdi/releases/tag/v1.5.1) · [GPL](licenses/GPL-3.0.txt) · [LGPL](licenses/LGPL-3.0.txt)
