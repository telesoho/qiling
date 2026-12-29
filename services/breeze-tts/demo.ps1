$body = @{
  input = "慢慢来嘛，莫着急，我陪你一起看。deepseek大模型，开源AI模型，国产之光。"
  instructions = "一位温柔幽默的年轻女生，声音轻柔，语速偏慢，语气亲切，"
  response_format = "wav"
} | ConvertTo-Json
Invoke-WebRequest -Uri http://127.0.0.1:8768/v1/audio/speech -Method POST -ContentType "application/json; charset=utf-8" -Body ([System.Text.Encoding]::UTF8.GetBytes($body)) -OutFile gentle-sichuan-girl.wav